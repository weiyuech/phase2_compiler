import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import {
  cloudCommandToLegacy, LegacyProtocolTracker, parseLegacyMessage,
  validateLegacyCommand, validateLegacyEvent,
} from '../server/runtime/legacy-protocol.js'
import {
  createLegacyConnector, decodeMp3ToPcm, downloadAudio, parseConnectorConfig,
  pcmAudioMessage, PCM_FRAME_BYTES,
} from '../scripts/legacy-connector.mjs'

const deviceId = 'AABBCCDDEEFF'
const clientId = '11111111-1111-4111-8111-111111111111'
const config = () => ({
  cloudUrl: 'ws://cloud.test/ws/livecast', deviceId, deviceToken: 'A'.repeat(48), clientId,
  robotUrl: 'ws://127.0.0.1:8765', robotHost: '127.0.0.1', robotPort: 8765,
  robotMode: 'client', production: false,
})
const heartbeat = ({ map = 'map-a', mapStatus = 'ready', path = 'path-a', goal = 1,
  goalStatus = 'done', object = 'car' } = {}) => ({
  system: { status: 'ready', battery: 87 },
  map: { name: map, status: mapStatus },
  task: { path_file: path, goal_id: goal, goal_status: goalStatus, goal_object: object, object_status: 'done' },
})
const goalCommand = (id, goal = 1, path = 'path-a') => ({
  command_id: id, action: 'set_goal', map_name: 'map-a', path_name: path, goal_id: goal, goal_object: 'car',
})
const goalAck = (goal = 1, path = 'path-a', accepted = true) => ({ robot_goal: {
  path_file: path, goal_id: goal, goal_object: 'car', goal_check: accepted,
} })

class FakeSocket extends EventEmitter {
  static instances = []
  constructor(url, options = {}) {
    super()
    this.url = url
    this.options = options
    this.readyState = 0
    this.bufferedAmount = 0
    this.sent = []
    FakeSocket.instances.push(this)
  }
  open() { this.readyState = 1; this.emit('open') }
  send(raw) { this.sent.push(JSON.parse(raw)) }
  receive(message) { this.emit('message', Buffer.from(JSON.stringify(message)), false) }
  terminate() {
    if (this.readyState === 3) return
    this.readyState = 3
    this.emit('close')
  }
  close() { this.terminate() }
}

function connectedConnector(options = {}) {
  FakeSocket.instances = []
  const connector = createLegacyConnector(config(), { WebSocketImpl: FakeSocket, reconnectMs: 5000,
    now: () => 1000, sleep: async () => {}, logger: { error() {} }, ...options })
  connector.start()
  const [cloud, robot] = FakeSocket.instances
  cloud.open()
  robot.open()
  cloud.receive({ type: 'hello_ack', session_id: 'session-1', bound: true, room_id: 'room-1' })
  return { connector, cloud, robot }
}

function fakeFfmpeg(pcm, { error } = {}) {
  return () => {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.stdin = new Writable({ write(_chunk, _encoding, callback) { callback() } })
    child.kill = () => {}
    process.nextTick(() => {
      if (error) child.emit('error', error)
      else { child.stdout.end(pcm); child.emit('close', 0) }
    })
    return child
  }
}

function audioFetch() {
  return async () => ({
    ok: true,
    headers: { get: () => '3' },
    body: (async function * () { yield Buffer.from('mp3') })(),
  })
}

test('configuration enforces production WSS, legacy WS and loopback server defaults', () => {
  const env = {
    NODE_ENV: 'production', LIVECAST_URL: 'wss://cloud.example/ws/livecast', DEVICE_ID: deviceId,
    DEVICE_TOKEN: 'A'.repeat(48), CLIENT_ID: clientId,
  }
  const parsed = parseConnectorConfig(env)
  assert.equal(parsed.robotMode, 'server')
  assert.equal(parsed.robotHost, '127.0.0.1')
  assert.equal(parsed.robotPort, 8765)
  assert.equal(parseConnectorConfig({ ...env, ROBOT_URL: 'ws://192.168.1.20:8765' }).robotMode, 'client')
  for (const wrong of [
    { LIVECAST_URL: 'ws://cloud.example/ws/livecast' },
    { LIVECAST_URL: 'wss://cloud.example/other' },
    { ROBOT_URL: 'wss://robot.example/ws' },
    { ROBOT_URL: 'ws://user:secret@127.0.0.1:8765' },
    { ROBOT_HOST: 'not-an-ip' },
    { ROBOT_PORT: '0' },
  ]) assert.throws(() => parseConnectorConfig({ ...env, ...wrong }), { code: 'CONFIG_INVALID' })
})

test('server mode passes the default loopback bind to WebSocketServer', () => {
  const parsed = parseConnectorConfig({ LIVECAST_URL: 'ws://127.0.0.1:8080/ws/livecast', DEVICE_ID: deviceId,
    DEVICE_TOKEN: 'A'.repeat(48), CLIENT_ID: clientId })
  class FakeServer extends EventEmitter {
    constructor(options) { super(); this.options = options; FakeServer.instance = this }
    close() {}
  }
  const connector = createLegacyConnector(parsed, { WebSocketServerImpl: FakeServer })
  connector.listenForRobot()
  assert.equal(FakeServer.instance.options.host, '127.0.0.1')
  assert.equal(FakeServer.instance.options.port, 8765)
  assert.equal(connector.robotReconnectTimer, null)
  connector.stop()
})

test('cloud commands convert to exact old JSON without invented firmware request IDs', () => {
  const command = goalCommand('cloud-cmd-1')
  assert.deepEqual(cloudCommandToLegacy(command), {
    set_goal: { path_name: 'path-a', goal_id: 1, goal_object: 'car' },
  })
  assert.equal(JSON.stringify(cloudCommandToLegacy(command)).includes('cloud-cmd-1'), false)
  assert.equal(JSON.stringify(cloudCommandToLegacy(command)).includes('map-a'), false)
  assert.deepEqual(cloudCommandToLegacy({ command_id: 'm', action: 'get_map_list' }), { get_map_list: 'all' })
  assert.deepEqual(cloudCommandToLegacy({ command_id: 'p', action: 'get_path_list', map_name: 'map-a' }),
    { get_path_list: 'map-a' })
  assert.deepEqual(cloudCommandToLegacy({ command_id: 's', action: 'switch_map', map_name: 'map-a' }),
    { set_switch_map: 'map-a' })
  assert.equal(cloudCommandToLegacy({ command_id: 'cancel', action: 'cancel_goal' }), null)
  for (const invalid of [
    { ...command, command_id: 1 }, { ...command, action: 'stop_motors' },
    { ...command, goal_id: -1 }, { ...command, extra: true },
    { command_id: 'x'.repeat(129), action: 'get_map_list' },
  ]) assert.throws(() => validateLegacyCommand(invalid))
})

test('heartbeat state, 1 Hz cadence, map/path replies and switch readiness are normalized', () => {
  let now = 0
  const tracker = new LegacyProtocolTracker({ now: () => now })
  let events = tracker.handle(JSON.stringify(heartbeat()))
  assert.equal(events[0].type, 'robot_state')
  assert.equal(events[0].state, 'READY')
  assert.equal(events[0].battery, 87)
  now = 1000
  events = tracker.handle(heartbeat())
  assert.equal(events[0].heartbeat_interval_ms, 1000)
  tracker.start({ command_id: 'maps-1', action: 'get_map_list' })
  events = tracker.handle({ robot_map_list: ['map-a', 'map-b'] })
  assert.deepEqual(events, [{ type: 'maps', command_id: 'maps-1', maps: ['map-a', 'map-b'] }])
  tracker.start({ command_id: 'paths-1', action: 'get_path_list', map_name: 'map-a' })
  assert.deepEqual(tracker.handle({ robot_map_list: ['late-map-reply'] }), [])
  events = tracker.handle({ robot_path_list: ['path-a'] })
  assert.deepEqual(events, [{ type: 'paths', command_id: 'paths-1', map_name: 'map-a', paths: ['path-a'] }])
  tracker.start({ command_id: 'switch-1', action: 'switch_map', map_name: 'map-b' })
  assert.deepEqual(tracker.handle({ robot_switch_map: 'true' }), [])
  events = tracker.handle(heartbeat({ map: 'map-b', mapStatus: 'ready' }))
  assert.deepEqual(events.at(-1), { type: 'switch_map_ack', command_id: 'switch-1', map_name: 'map-b', accepted: true })
  assert.throws(() => parseLegacyMessage('{"system":{}}'), { code: 'LEGACY_MESSAGE_INVALID' })
  assert.throws(() => validateLegacyEvent({ type: 'robot_state', ts: 1, state: 'READY', tenantId: 'forged' }))
})

test('matching ACK and post-ACK done advance only their own command; late events and timeout fail closed', () => {
  let now = 0
  const tracker = new LegacyProtocolTracker({ now: () => now, ackTimeoutMs: 5000, arrivalTimeoutMs: 10000 })
  tracker.handle(heartbeat())
  const first = tracker.start(goalCommand('goal-1', 1))
  assert.deepEqual(first.wire, { set_goal: { path_name: 'path-a', goal_id: 1, goal_object: 'car' } })
  // A pre-ACK done heartbeat is state only, never arrival.
  assert.equal(tracker.handle(heartbeat()).some(event => event.type === 'arrived'), false)
  let events = tracker.handle(goalAck(1))
  assert.deepEqual(events.map(event => event.type), ['goal_ack'])
  now = 1000
  events = tracker.handle(heartbeat())
  assert.deepEqual(events.map(event => event.type), ['robot_state', 'arrived'])
  assert.equal(events[1].command_id, 'goal-1')

  tracker.start(goalCommand('goal-2', 2, 'path-b'))
  assert.deepEqual(tracker.handle(goalAck(1)), [])
  now = 2000
  events = tracker.handle(heartbeat({ path: 'path-a', goal: 1 }))
  assert.deepEqual(events.map(event => event.type), ['robot_state'])
  assert.equal(tracker.pending.command.command_id, 'goal-2')
  assert.equal(tracker.pending.accepted, false)
  events = tracker.handle(goalAck(2, 'path-b'))
  assert.equal(events[0].command_id, 'goal-2')
  now = 3000
  events = tracker.handle(heartbeat({ path: 'path-b', goal: 2 }))
  assert.equal(events.at(-1).type, 'arrived')
  assert.equal(events.at(-1).command_id, 'goal-2')

  tracker.start(goalCommand('goal-3', 3, 'path-c'))
  now = 8001
  events = tracker.expire()
  assert.equal(tracker.state, 'UNKNOWN')
  assert.equal(events.at(-1).code, 'GOAL_ACK_TIMEOUT')
  assert.equal(events.at(-1).command_id, 'goal-3')
  assert.deepEqual(tracker.handle(goalAck(3, 'path-c')), [])
  assert.throws(() => tracker.start(goalCommand('goal-4', 4, 'path-d')), { code: 'MAP_NOT_READY' })
  // A fresh ready heartbeat permits only an explicit new request, never a resend.
  tracker.handle(heartbeat({ path: 'path-b', goal: 2 }))
  assert.equal(tracker.start(goalCommand('goal-4', 4, 'path-d')).wire.set_goal.goal_id, 4)
  const cancelled = tracker.start({ command_id: 'cancel-4', action: 'cancel_goal' })
  assert.equal(cancelled.wire, null)
  assert.equal(cancelled.events[0].reason, 'cancelled')
  assert.equal(cancelled.events[0].command_id, 'goal-4')
})

test('cloud disconnect cancels waits, blocks new goals and reconnect does not replay motion', () => {
  const { connector, cloud, robot } = connectedConnector()
  assert.deepEqual(cloud.sent[0].features, ['legacy_ws_v1'])
  cloud.receive({ type: 'ping', ts: 123 })
  assert.deepEqual(cloud.sent.at(-1), { type: 'pong', ts: 123 })
  robot.receive(heartbeat())
  cloud.receive({ type: 'legacy_command', ...goalCommand('goal-online', 1) })
  assert.equal(robot.sent.filter(message => message.set_goal).length, 1)
  assert.equal(connector.protocol.pending.command.command_id, 'goal-online')
  cloud.terminate()
  assert.equal(connector.protocol.pending, null)
  assert.equal(connector.protocol.state, 'UNKNOWN')
  assert.equal(connector.cloudReady, false)
  connector.handleLegacyCommand({ type: 'legacy_command', ...goalCommand('goal-while-down', 2, 'path-b') })
  assert.equal(robot.sent.filter(message => message.set_goal).length, 1)

  connector.connectCloud()
  const replacement = FakeSocket.instances.at(-1)
  replacement.open()
  replacement.receive({ type: 'hello_ack', session_id: 'session-2', bound: true, room_id: 'room-1' })
  assert.equal(robot.sent.filter(message => message.set_goal).length, 1)
  assert.equal(connector.protocol.pending, null)
  connector.stop()
})

test('synthetic MP3 decoding sends 640-byte PCM frames and estimated completion', async () => {
  const pcm = Buffer.alloc(1280, 7)
  const { connector, cloud, robot } = connectedConnector({ fetchImpl: audioFetch(), spawnImpl: fakeFfmpeg(pcm) })
  await connector.handlePlayAudio({ type: 'play_audio', stream_id: 'stream-1', url: 'https://audio.example/complete.mp3' })
  const frames = robot.sent.filter(message => message.audio)
  assert.equal(frames.length, 2)
  assert.deepEqual(frames.map(message => message.audio.seq), [1, 2])
  assert.equal(frames.every(message => message.audio.sample === '16' && message.audio.type === 'pcm'), true)
  assert.equal(frames.every(message => Buffer.from(message.audio.data, 'base64').length === PCM_FRAME_BYTES), true)
  const started = cloud.sent.find(message => message.type === 'audio_started')
  const finished = cloud.sent.find(message => message.type === 'audio_finished')
  assert.equal(started.stream_id, 'stream-1')
  assert.deepEqual(finished, { type: 'audio_finished', stream_id: 'stream-1', reason: 'completed',
    played_ms: 40, completion_basis: 'estimated' })
  assert.equal(connector.audioJob, null)
  connector.stop()
})

test('stop_audio settles only local sending with estimated played time and no buffer-clear claim', async () => {
  const pcm = Buffer.alloc(1920, 3)
  let connector
  const sleep = async () => connector.stopAudio('stream-stop')
  ;({ connector } = connectedConnector({ fetchImpl: audioFetch(), spawnImpl: fakeFfmpeg(pcm), sleep }))
  await connector.handlePlayAudio({ type: 'play_audio', stream_id: 'stream-stop', url: 'http://audio.example/short.mp3' })
  assert.equal(connector.robot.sent.filter(message => message.audio).length, 1)
  const finished = connector.cloud.sent.filter(message => message.type === 'audio_finished')
  assert.deepEqual(finished, [{ type: 'audio_finished', stream_id: 'stream-stop', reason: 'stopped',
    played_ms: 20, completion_basis: 'estimated' }])
  assert.equal(Object.hasOwn(finished[0], 'emergency_stop'), false)
  assert.equal(Object.hasOwn(finished[0], 'buffer_cleared'), false)
  connector.stop()
})

test('missing ffmpeg is explicit, download bounds fail closed, and PCM frames stay strict', async () => {
  const missing = Object.assign(new Error('spawn failed'), { code: 'ENOENT' })
  await assert.rejects(decodeMp3ToPcm(Buffer.from('mp3'), { spawnImpl: fakeFfmpeg(null, { error: missing }) }), {
    code: 'FFMPEG_UNAVAILABLE', message: 'ffmpeg executable not found; install ffmpeg to use legacy audio',
  })
  await assert.rejects(downloadAudio('https://audio.example/huge.mp3', {
    fetchImpl: async () => ({ ok: true, headers: { get: () => '100' }, body: (async function * () {})() }),
    maxBytes: 10,
  }), { code: 'AUDIO_DOWNLOAD_TOO_LARGE' })
  assert.deepEqual(pcmAudioMessage(Buffer.alloc(640), 1).audio.data, Buffer.alloc(640).toString('base64'))
  assert.throws(() => pcmAudioMessage(Buffer.alloc(641), 1), { code: 'AUDIO_PCM_INVALID' })
  assert.throws(() => pcmAudioMessage(Buffer.alloc(2), 0), { code: 'AUDIO_PCM_INVALID' })
})

test('audio preparation failure returns a failed receipt without logging secrets or URLs', async () => {
  const missing = Object.assign(new Error('spawn failed'), { code: 'ENOENT' })
  const logs = []
  const secretToken = 'A'.repeat(48)
  const { connector, cloud } = connectedConnector({ fetchImpl: audioFetch(),
    spawnImpl: fakeFfmpeg(null, { error: missing }), logger: { error: line => logs.push(line) } })
  await connector.handlePlayAudio({ type: 'play_audio', stream_id: 'stream-failed',
    url: `https://user:${secretToken}@audio.example/private.mp3` })
  // URLs containing user info are rejected before download, with a terminal failure.
  assert.deepEqual(cloud.sent.at(-1), { type: 'audio_finished', stream_id: 'stream-failed',
    reason: 'failed', played_ms: 0, completion_basis: 'estimated' })
  await connector.handlePlayAudio({ type: 'play_audio', stream_id: 'stream-ffmpeg',
    url: 'https://audio.example/private.mp3?signature=secret' })
  assert.equal(cloud.sent.at(-1).reason, 'failed')
  assert.equal(cloud.sent.at(-1).stream_id, 'stream-ffmpeg')
  assert.equal(logs.some(line => line.includes('ffmpeg executable was not found')), true)
  assert.equal(logs.join('\n').includes(secretToken) || logs.join('\n').includes('audio.example'), false)
  connector.stop()
})
