import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { isIP } from 'node:net'
import { pathToFileURL } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'
import {
  LEGACY_FEATURE, LegacyProtocolTracker, parseLegacyMessage,
  validateLegacyCommand, validateLegacyEvent,
} from '../server/runtime/legacy-protocol.js'

export const PCM_FRAME_BYTES = 640
export const PCM_FRAME_MS = 20
const PCM_BYTES_PER_MS = 32
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DEVICE = /^[0-9A-F]{12}$/
const TOKEN = /^[A-Za-z0-9_-]{43,128}$/
const STREAM = /^[A-Za-z0-9_-]{1,128}$/
const RECONNECT_MS = 5000

function connectorError(code, message) {
  return Object.assign(new Error(message), { code })
}

function parseUrl(value, name, protocols) {
  if (typeof value !== 'string' || !value || value.length > 2048) throw connectorError('CONFIG_INVALID', `${name} is required`)
  let url
  try { url = new URL(value) } catch { throw connectorError('CONFIG_INVALID', `${name} is invalid`) }
  if (!protocols.includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw connectorError('CONFIG_INVALID', `${name} has an invalid scheme or contains credentials/query data`)
  }
  return url
}

export function parseConnectorConfig(env = process.env) {
  const production = env.NODE_ENV === 'production'
  const cloud = parseUrl(env.LIVECAST_URL, 'LIVECAST_URL', production ? ['wss:'] : ['ws:', 'wss:'])
  if (cloud.pathname !== '/ws/livecast') throw connectorError('CONFIG_INVALID', 'LIVECAST_URL must use /ws/livecast')
  const deviceId = env.DEVICE_ID?.toUpperCase()
  if (!DEVICE.test(deviceId || '') || !TOKEN.test(env.DEVICE_TOKEN || '') || !UUID.test(env.CLIENT_ID || '')) {
    throw connectorError('CONFIG_INVALID', 'DEVICE_ID, DEVICE_TOKEN or CLIENT_ID is invalid')
  }
  let robotUrl = null
  if (env.ROBOT_URL) {
    robotUrl = parseUrl(env.ROBOT_URL, 'ROBOT_URL', ['ws:']).href
  }
  const robotHost = env.ROBOT_HOST || '127.0.0.1'
  if (!isIP(robotHost)) throw connectorError('CONFIG_INVALID', 'ROBOT_HOST must be an explicit IP address')
  const robotPort = env.ROBOT_PORT === undefined || env.ROBOT_PORT === '' ? 8765 : Number(env.ROBOT_PORT)
  if (!Number.isInteger(robotPort) || robotPort < 1 || robotPort > 65535) {
    throw connectorError('CONFIG_INVALID', 'ROBOT_PORT is invalid')
  }
  return {
    cloudUrl: cloud.href, deviceId, deviceToken: env.DEVICE_TOKEN, clientId: env.CLIENT_ID,
    robotUrl, robotHost, robotPort, robotMode: robotUrl ? 'client' : 'server', production,
  }
}

function abortError() {
  return Object.assign(new Error('Operation aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const timer = setTimeout(done, ms)
    function done() {
      signal?.removeEventListener('abort', aborted)
      resolve()
    }
    function aborted() {
      clearTimeout(timer)
      reject(abortError())
    }
    signal?.addEventListener('abort', aborted, { once: true })
  })
}

/** Download only a complete HTTP(S) MP3 resource, with redirects disabled and
 * both compressed-source bytes and elapsed time bounded. */
export async function downloadAudio(url, { fetchImpl = fetch, maxBytes = 10 * 1024 * 1024,
  timeoutMs = 15000, signal } = {}) {
  if (signal?.aborted) throw abortError()
  const parsed = validAudioUrl(url)
  if (!parsed) throw connectorError('AUDIO_DOWNLOAD_FAILED', 'Audio URL is invalid')
  const controller = new AbortController()
  const aborted = () => controller.abort(signal.reason)
  signal?.addEventListener('abort', aborted, { once: true })
  const timer = setTimeout(() => controller.abort(connectorError('AUDIO_DOWNLOAD_TIMEOUT', 'Audio download timed out')), timeoutMs)
  try {
    let response
    try {
      response = await fetchImpl(parsed, { method: 'GET', redirect: 'error', credentials: 'omit', signal: controller.signal })
    } catch (error) {
      if (signal?.aborted) throw abortError()
      throw connectorError('AUDIO_DOWNLOAD_FAILED', 'Audio download failed or timed out')
    }
    if (!response?.ok || !response.body) throw connectorError('AUDIO_DOWNLOAD_FAILED', 'Audio download returned no successful body')
    const declared = Number(response.headers?.get?.('content-length'))
    if (Number.isFinite(declared) && declared > maxBytes) throw connectorError('AUDIO_DOWNLOAD_TOO_LARGE', 'Audio source exceeds size limit')
    const chunks = []
    let size = 0
    try {
      for await (const value of response.body) {
        const chunk = Buffer.from(value)
        size += chunk.length
        if (size > maxBytes) throw connectorError('AUDIO_DOWNLOAD_TOO_LARGE', 'Audio source exceeds size limit')
        chunks.push(chunk)
      }
    } catch (error) {
      if (error.code === 'AUDIO_DOWNLOAD_TOO_LARGE') throw error
      if (signal?.aborted) throw abortError()
      throw connectorError('AUDIO_DOWNLOAD_FAILED', 'Audio download was interrupted or timed out')
    }
    if (!size) throw connectorError('AUDIO_DOWNLOAD_FAILED', 'Audio source is empty')
    return Buffer.concat(chunks, size)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', aborted)
  }
}

/** Decode with an argv-only child process, never a shell. Output is bounded so
 * malformed input cannot create an unlimited PCM buffer. */
export async function decodeMp3ToPcm(input, { spawnImpl = spawn, ffmpegPath = 'ffmpeg',
  timeoutMs = 20000, maxPcmBytes = 64 * 1024 * 1024, signal } = {}) {
  if (!Buffer.isBuffer(input) || !input.length) throw connectorError('AUDIO_DECODE_FAILED', 'MP3 input is empty')
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawnImpl(ffmpegPath, ['-v', 'error', '-nostdin', '-i', 'pipe:0',
        '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', '-acodec', 'pcm_s16le', 'pipe:1'],
      { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      return reject(connectorError(error.code === 'ENOENT' ? 'FFMPEG_UNAVAILABLE' : 'AUDIO_DECODE_FAILED',
        error.code === 'ENOENT' ? 'ffmpeg executable not found; install ffmpeg to use legacy audio' : 'Unable to start ffmpeg'))
    }
    const chunks = []
    let size = 0, settled = false
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(connectorError('AUDIO_DECODE_TIMEOUT', 'ffmpeg decoding timed out'))
    }, timeoutMs)
    const aborted = () => {
      child.kill('SIGKILL')
      finish(abortError())
    }
    function finish(error, value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', aborted)
      if (error) reject(error)
      else resolve(value)
    }
    signal?.addEventListener('abort', aborted, { once: true })
    if (signal?.aborted) return aborted()
    child.once('error', error => finish(connectorError(error.code === 'ENOENT' ? 'FFMPEG_UNAVAILABLE' : 'AUDIO_DECODE_FAILED',
      error.code === 'ENOENT' ? 'ffmpeg executable not found; install ffmpeg to use legacy audio' : 'ffmpeg decoding failed')))
    child.stdout.on('data', chunk => {
      size += chunk.length
      if (size > maxPcmBytes) {
        child.kill('SIGKILL')
        finish(connectorError('AUDIO_DECODE_TOO_LARGE', 'Decoded PCM exceeds size limit'))
      } else chunks.push(Buffer.from(chunk))
    })
    child.stdout.once('error', () => finish(connectorError('AUDIO_DECODE_FAILED', 'Unable to read ffmpeg output')))
    child.stderr.on('data', () => {})
    child.stdin.on('error', () => {})
    child.once('close', code => {
      if (code !== 0) return finish(connectorError('AUDIO_DECODE_FAILED', 'ffmpeg could not decode the MP3 source'))
      const pcm = Buffer.concat(chunks, size)
      if (!pcm.length || pcm.length % 2) return finish(connectorError('AUDIO_DECODE_FAILED', 'ffmpeg produced invalid PCM'))
      finish(null, pcm)
    })
    child.stdin.end(input)
  })
}

export function pcmAudioMessage(pcm, seq) {
  if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length > PCM_FRAME_BYTES || pcm.length % 2
    || !Number.isSafeInteger(seq) || seq < 1) throw connectorError('AUDIO_PCM_INVALID', 'Invalid PCM frame')
  return { audio: { type: 'pcm', sample: '16', seq, data: pcm.toString('base64') } }
}

function deviceCode(deviceId) {
  return `LC-${deviceId.slice(4, 8)}-${deviceId.slice(8)}`
}

function validAudioUrl(value) {
  try {
    if (typeof value !== 'string' || !value || value.length > 2048) return null
    const url = new URL(value)
    // Signed media URLs commonly need their query string. User info and
    // fragments remain forbidden; only HTTP(S) resources are downloadable.
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) return null
    return url.href
  } catch { return null }
}

export class LegacyConnector extends EventEmitter {
  constructor(config, {
    WebSocketImpl = WebSocket, WebSocketServerImpl = WebSocketServer,
    fetchImpl = fetch, spawnImpl = spawn, ffmpegPath = 'ffmpeg', now = () => Date.now(),
    sleep = wait, reconnectMs = RECONNECT_MS, commandTimeoutMs = 5000, ackTimeoutMs = 5000,
    arrivalTimeoutMs = 180000, heartbeatTimeoutMs = 10000,
    audioDownloadBytes = 10 * 1024 * 1024, audioDownloadTimeoutMs = 15000,
    audioDecodeBytes = 64 * 1024 * 1024, audioDecodeTimeoutMs = 20000,
    logger = console,
  } = {}) {
    super()
    this.config = config
    this.WebSocketImpl = WebSocketImpl
    this.WebSocketServerImpl = WebSocketServerImpl
    this.fetchImpl = fetchImpl
    this.spawnImpl = spawnImpl
    this.ffmpegPath = ffmpegPath
    this.now = now
    this.sleep = sleep
    this.reconnectMs = reconnectMs
    this.logger = logger
    this.audioLimits = { downloadBytes: audioDownloadBytes, downloadTimeoutMs: audioDownloadTimeoutMs,
      decodeBytes: audioDecodeBytes, decodeTimeoutMs: audioDecodeTimeoutMs }
    this.protocol = new LegacyProtocolTracker({ now, commandTimeoutMs, ackTimeoutMs, arrivalTimeoutMs, heartbeatTimeoutMs })
    this.cloud = null
    this.robot = null
    this.robotServer = null
    this.cloudReady = false
    this.cloudBound = false
    this.cloudReconnectTimer = null
    this.robotReconnectTimer = null
    this.audioJob = null
    this.stopped = false
  }

  start() {
    if (this.stopped) throw connectorError('CONNECTOR_STOPPED', 'Connector is stopped')
    this.connectCloud()
    if (this.config.robotMode === 'client') this.connectRobot()
    else this.listenForRobot()
    return this
  }

  open(socket) {
    return !!socket && socket.readyState === 1
  }

  write(socket, message) {
    if (!this.open(socket) || (Number.isFinite(socket.bufferedAmount) && socket.bufferedAmount > 1024 * 1024)) return false
    try { socket.send(JSON.stringify(message)); return true } catch { return false }
  }

  connectCloud() {
    if (this.stopped || this.cloud) return
    let socket
    try {
      socket = new this.WebSocketImpl(this.config.cloudUrl, {
        headers: {
          authorization: `Bearer ${this.config.deviceToken}`,
          'device-id': this.config.deviceId,
          'device-code': deviceCode(this.config.deviceId),
          'client-id': this.config.clientId,
          'protocol-version': '1',
        },
        rejectUnauthorized: true, followRedirects: false, perMessageDeflate: false,
        maxPayload: 64 * 1024, closeTimeout: 1000,
      })
    } catch {
      this.scheduleCloudReconnect()
      return
    }
    this.cloud = socket
    socket.on('open', () => {
      if (this.cloud !== socket || this.stopped) return
      this.write(socket, { type: 'hello', version: 1, device_id: this.config.deviceId,
        device_code: deviceCode(this.config.deviceId), client_id: this.config.clientId,
        features: [LEGACY_FEATURE] })
    })
    socket.on('message', (raw, binary) => {
      if (this.cloud !== socket || binary || this.stopped) return
      let message
      try { message = JSON.parse(raw.toString()) } catch { return }
      try { this.handleCloudMessage(message) } catch { socket.terminate() }
    })
    socket.on('unexpected-response', () => socket.terminate())
    socket.on('error', () => {})
    socket.on('close', () => {
      if (this.cloud !== socket) return
      this.cloud = null
      this.cloudReady = false
      this.cloudBound = false
      // Fail closed: pending waits and local audio die here. Nothing is replayed
      // or resumed after a later hello, especially no goal or route.
      this.protocol.reset('cloud_disconnected')
      if (this.audioJob) this.settleAudio(this.audioJob, 'failed', false)
      this.emit('cloud_disconnected')
      this.scheduleCloudReconnect()
    })
  }

  scheduleCloudReconnect() {
    if (this.stopped || this.cloudReconnectTimer) return
    this.cloudReconnectTimer = setTimeout(() => {
      this.cloudReconnectTimer = null
      this.connectCloud()
    }, this.reconnectMs)
  }

  cloudWrite(message) {
    return this.cloudReady && this.cloudBound && this.write(this.cloud, message)
  }

  sendLegacyEvent(event) {
    try { return this.cloudWrite({ type: 'legacy_event', event: validateLegacyEvent(event) }) } catch { return false }
  }

  handleCloudMessage(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return
    if (message.type === 'ping') {
      if (this.open(this.cloud)) this.write(this.cloud, { type: 'pong', ...(Number.isSafeInteger(message.ts) ? { ts: message.ts } : {}) })
      return
    }
    if (message.type === 'hello_ack') {
      if (typeof message.bound !== 'boolean' || typeof message.session_id !== 'string' || !message.session_id) {
        this.cloud?.terminate()
        return
      }
      this.cloudReady = true
      this.cloudBound = message.bound
      this.emit('cloud_ready', { bound: message.bound })
      return
    }
    if (message.type === 'points_sync' || message.type === 'pong') return
    if (!this.cloudReady || !this.cloudBound) return
    if (message.type === 'legacy_command') return this.handleLegacyCommand(message)
    if (message.type === 'play_audio') return void this.handlePlayAudio(message)
    if (message.type === 'stop_audio') {
      if (typeof message.stream_id === 'string') this.stopAudio(message.stream_id)
    }
  }

  connectRobot() {
    if (this.stopped || this.robot || this.config.robotMode !== 'client') return
    let socket
    try {
      socket = new this.WebSocketImpl(this.config.robotUrl, {
        perMessageDeflate: false, maxPayload: 64 * 1024, closeTimeout: 1000,
      })
    } catch {
      this.scheduleRobotReconnect()
      return
    }
    // Reserve the socket before open so a second attempt cannot overlap it.
    this.robot = socket
    socket.on('open', () => this.acceptRobot(socket, false))
    socket.on('message', (raw, binary) => this.handleRobotFrame(socket, raw, binary))
    socket.on('error', () => {})
    socket.on('close', () => this.robotClosed(socket))
  }

  scheduleRobotReconnect() {
    if (this.stopped || this.config.robotMode !== 'client' || this.robotReconnectTimer) return
    this.robotReconnectTimer = setTimeout(() => {
      this.robotReconnectTimer = null
      this.connectRobot()
    }, this.reconnectMs)
  }

  listenForRobot() {
    if (this.stopped || this.robotServer || this.config.robotMode !== 'server') return
    try {
      // Default is loopback. A LAN bind requires an explicit ROBOT_HOST; no
      // public listener, port forwarding, or inbound cloud exposure is needed.
      this.robotServer = new this.WebSocketServerImpl({ host: this.config.robotHost,
        port: this.config.robotPort, perMessageDeflate: false, maxPayload: 64 * 1024 })
      this.robotServer.on('listening', () => this.emit('robot_listening', { host: this.config.robotHost, port: this.config.robotPort }))
      this.robotServer.on('connection', socket => this.acceptRobot(socket, true))
      this.robotServer.on('error', () => this.emit('robot_server_error'))
    } catch { this.emit('robot_server_error') }
  }

  acceptRobot(socket, alreadyOpen) {
    if (this.stopped || (!alreadyOpen && this.robot !== socket)) return
    const previous = this.robot
    if (previous && previous !== socket) previous.terminate()
    this.robot = socket
    for (const event of this.protocol.reset('robot_replaced')) this.sendLegacyEvent(event)
    if (alreadyOpen) {
      socket.on('message', (raw, binary) => this.handleRobotFrame(socket, raw, binary))
      socket.on('error', () => {})
      socket.on('close', () => this.robotClosed(socket))
    }
    this.emit('robot_connected')
  }

  handleRobotFrame(socket, raw, binary) {
    if (this.robot !== socket || binary || this.stopped || !this.open(socket)) return
    try {
      // Parse once for early rejection; the tracker performs the same pure parse
      // before any state transition or event emission.
      parseLegacyMessage(raw)
      for (const event of this.protocol.handle(raw)) this.sendLegacyEvent(event)
    } catch {
      this.sendLegacyEvent({ type: 'error', code: 'LEGACY_MESSAGE_INVALID',
        message: 'Ignored malformed legacy robot frame', retryable: false })
    }
  }

  robotClosed(socket) {
    if (this.robot !== socket) return
    this.robot = null
    for (const event of this.protocol.reset('robot_disconnected')) this.sendLegacyEvent(event)
    if (this.audioJob) this.settleAudio(this.audioJob, 'failed', true)
    this.emit('robot_disconnected')
    this.scheduleRobotReconnect()
  }

  commandError(commandId, code, message) {
    this.sendLegacyEvent({ type: 'error', ...(typeof commandId === 'string' && commandId.length <= 128 ? { command_id: commandId } : {}),
      code, message, retryable: false })
  }

  handleLegacyCommand(message) {
    for (const event of this.protocol.expire()) this.sendLegacyEvent(event)
    let command
    try { command = validateLegacyCommand(message) } catch {
      return this.commandError(message?.command_id, 'LEGACY_COMMAND_INVALID', 'Invalid legacy command')
    }
    // In particular, set_goal cannot even enter local preflight while the cloud
    // is down or unbound. Reconnection never re-enters this method by itself.
    if (!this.cloudReady || !this.cloudBound) return
    if (!this.open(this.robot)) return this.commandError(command.command_id, 'ROBOT_DISCONNECTED', 'Legacy robot is not connected')
    let result
    try { result = this.protocol.start(command) } catch (error) {
      return this.commandError(command.command_id, error.code || 'LEGACY_COMMAND_REJECTED', 'Legacy command was not sent')
    }
    for (const event of result.events) this.sendLegacyEvent(event)
    if (!result.wire) return
    if (!this.write(this.robot, result.wire)) {
      for (const event of this.protocol.reset('robot_write_failed')) this.sendLegacyEvent(event)
    }
  }

  async handlePlayAudio(message) {
    const streamId = message?.stream_id
    const url = validAudioUrl(message?.url)
    if (!STREAM.test(streamId || '') || !url) {
      if (STREAM.test(streamId || '')) this.cloudWrite({ type: 'audio_finished', stream_id: streamId,
        reason: 'failed', played_ms: 0, completion_basis: 'estimated' })
      return
    }
    if (this.audioJob) this.settleAudio(this.audioJob, 'stopped', true)
    const job = { streamId, url, controller: new AbortController(), sentBytes: 0, settled: false }
    this.audioJob = job
    await this.runAudio(job)
  }

  audioActive(job) {
    return this.audioJob === job && !job.settled && !job.controller.signal.aborted
      && this.cloudReady && this.cloudBound && this.open(this.robot)
  }

  async runAudio(job) {
    try {
      const mp3 = await downloadAudio(job.url, { fetchImpl: this.fetchImpl,
        maxBytes: this.audioLimits.downloadBytes, timeoutMs: this.audioLimits.downloadTimeoutMs,
        signal: job.controller.signal })
      const pcm = await decodeMp3ToPcm(mp3, { spawnImpl: this.spawnImpl, ffmpegPath: this.ffmpegPath,
        maxPcmBytes: this.audioLimits.decodeBytes, timeoutMs: this.audioLimits.decodeTimeoutMs,
        signal: job.controller.signal })
      if (!this.audioActive(job)) throw abortError()
      if (!this.cloudWrite({ type: 'audio_started', stream_id: job.streamId })) throw connectorError('AUDIO_SEND_FAILED', 'Cloud audio receipt failed')
      let previousSentAt = null
      for (let offset = 0, seq = 1; offset < pcm.length; offset += PCM_FRAME_BYTES, seq++) {
        if (!this.audioActive(job)) throw abortError()
        // Never burst catch-up frames after a stalled event loop: each real-time
        // frame remains at least 20 ms behind the preceding local write.
        const delay = previousSentAt === null ? 0 : Math.max(0, previousSentAt + PCM_FRAME_MS - this.now())
        if (delay) await this.sleep(delay, job.controller.signal)
        if (!this.audioActive(job)) throw abortError()
        const frame = Buffer.from(pcm.buffer, pcm.byteOffset + offset, Math.min(PCM_FRAME_BYTES, pcm.length - offset))
        if (!this.write(this.robot, pcmAudioMessage(frame, seq))) throw connectorError('AUDIO_SEND_FAILED', 'Legacy robot audio send failed')
        job.sentBytes += frame.length
        previousSentAt = this.now()
      }
      // This means all frames were written locally, not that the speaker drained
      // its buffer. The duration is inferred solely from PCM bytes sent.
      this.settleAudio(job, 'completed', true)
    } catch (error) {
      if (!job.settled) {
        if (error.code === 'FFMPEG_UNAVAILABLE') this.logger.error?.('Legacy audio unavailable: ffmpeg executable was not found.')
        else if (error.name !== 'AbortError') this.logger.error?.('Legacy audio download, decode or local send failed.')
        this.settleAudio(job, 'failed', true)
      }
    } finally {
      if (this.audioJob === job) this.audioJob = null
    }
  }

  settleAudio(job, reason, emitReceipt) {
    if (!job || job.settled) return false
    job.settled = true
    job.controller.abort()
    const playedMs = Math.round(job.sentBytes / PCM_BYTES_PER_MS)
    if (emitReceipt) this.cloudWrite({ type: 'audio_finished', stream_id: job.streamId,
      reason, played_ms: playedMs, completion_basis: 'estimated' })
    return true
  }

  stopAudio(streamId) {
    const job = this.audioJob
    if (!job || job.streamId !== streamId) return false
    // This stops only this connector's future PCM writes. It is not a chassis
    // emergency stop and cannot retract or clear robot/socket buffered audio.
    return this.settleAudio(job, 'stopped', true)
  }

  stop() {
    if (this.stopped) return
    this.stopped = true
    clearTimeout(this.cloudReconnectTimer)
    clearTimeout(this.robotReconnectTimer)
    this.cloudReconnectTimer = null
    this.robotReconnectTimer = null
    this.cloudReady = false
    this.cloudBound = false
    this.protocol.reset('connector_stopped')
    if (this.audioJob) this.settleAudio(this.audioJob, 'stopped', false)
    const cloud = this.cloud, robot = this.robot
    this.cloud = null
    this.robot = null
    try { cloud?.terminate() } catch {}
    try { robot?.terminate() } catch {}
    try { this.robotServer?.close() } catch {}
    this.robotServer = null
  }
}

export function createLegacyConnector(config, options) {
  return new LegacyConnector(config, options)
}

async function main() {
  const connector = createLegacyConnector(parseConnectorConfig())
  connector.start()
  console.error(`Legacy connector started in ${connector.config.robotMode} robot mode.`)
  const shutdown = () => connector.stop()
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main() } catch {
    // Configuration and network errors never include tokens, URLs or peer frames.
    console.error('Legacy connector could not start. Check endpoint schemes, identity fields and local robot settings.')
    process.exitCode = 1
  }
}
