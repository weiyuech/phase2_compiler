import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { isIP } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { LEGACY_FEATURE, validateLegacyCommand, validateLegacyEvent } from './legacy-protocol.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const devicePattern = /^[0-9A-F]{12}$/
const insertStreamPattern = /^[A-Za-z0-9_-]{1,128}$/
const maxInsertMs = 24 * 60 * 60 * 1000
const validInsertMs = value => Number.isSafeInteger(value) && value >= 0 && value <= maxInsertMs
const insertReceiptTypes = new Set(['insert_ready', 'insert_started', 'insert_finished', 'insert_failed', 'insert_skipped'])
const insertErrors = new Map([[-1, 'Audio download failed'], [-2, 'Audio decoding failed'], [-3, 'Insufficient audio memory']])
function validateSentenceInsertTrialScope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'deviceId,roomId,tenantId'
    || typeof value.deviceId !== 'string' || !devicePattern.test(value.deviceId)
    || typeof value.tenantId !== 'string' || !UUID.test(value.tenantId)
    || typeof value.roomId !== 'string' || !UUID.test(value.roomId)) {
    throw new Error('Invalid ROBOT_SENTENCE_INSERT_TRIAL_SCOPE')
  }
  return Object.freeze({ deviceId: value.deviceId, tenantId: value.tenantId.toLowerCase(), roomId: value.roomId.toLowerCase() })
}
export function parseRobotSentenceInsertTrialScope(raw) {
  if (raw === undefined || raw === '') return null
  let value
  try { value = JSON.parse(raw) } catch { throw new Error('Invalid ROBOT_SENTENCE_INSERT_TRIAL_SCOPE') }
  return validateSentenceInsertTrialScope(value)
}
function helloFeatures(value) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 32 || value.some(feature => typeof feature !== 'string'
    || !/^[A-Za-z0-9_-]{1,64}$/.test(feature))) return null
  return [...new Set(value)]
}
function validInsertUrl(value) {
  if (typeof value !== 'string' || !value.length || value.length > 2048) return false
  try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password } catch { return false }
}
const digest = value => createHash('sha256').update(value).digest()
export const deviceCode = deviceId => `LC-${deviceId.slice(4, 8)}-${deviceId.slice(8)}`

/** Operator-only inventory. No secrets are issued to a browser or learned from
 * an untrusted hello. A short code is only an index, never a full MAC decoder. */
export async function loadRobotInventory(path) {
  if (!path) return []
  const info = await stat(path)
  if (!info.isFile() || info.size > 1024 * 1024 || (info.mode & 0o077)) throw new Error('ROBOT_DEVICES_FILE must be a private regular file (mode 0600)')
  return normalizeRobotInventory(JSON.parse(await readFile(path, 'utf8')))
}

export function normalizeRobotInventory(data) {
  if (!Array.isArray(data) || data.length > 256) throw new Error('Invalid robot inventory')
  const ids = new Set(), hashes = new Set()
  return data.map(row => {
    if (!row || !devicePattern.test(row.deviceId) || !UUID.test(row.tenantId)
      || typeof row.tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(row.tokenHash)
      || typeof row.name !== 'string' || !row.name.trim() || row.name.length > 80
      || ids.has(row.deviceId) || hashes.has(row.tokenHash)
      || row.tokenHash === digest('lc_dev_token_2026').toString('hex')) throw new Error('Invalid or shared robot identity credentials')
    ids.add(row.deviceId); hashes.add(row.tokenHash)
    return Object.freeze({ deviceId: row.deviceId, tenantId: row.tenantId.toLowerCase(),
      name: row.name.trim(), deviceCode: deviceCode(row.deviceId), tokenHash: row.tokenHash })
  })
}

/** Owns transport only. All room authorization and commands use server-owned
 * scopes. One process must exclusively own this inventory; no public mock use. */
export function createRobotGateway({ server, inventory = [], authenticateIssued, production = false, tlsProxyAddresses = [],
  robotSentenceInsertEnabled = false, robotSentenceInsertTrialScope = null,
  onHello, onSelect, onStopRequested, onReceipt, onInsertReceipt, onLegacyEvent, onDisconnect = () => {} } = {}) {
  if (!Array.isArray(tlsProxyAddresses) || tlsProxyAddresses.some(ip => !isIP(ip))) throw new Error('Robot TLS proxies must be explicit IP addresses')
  inventory = normalizeRobotInventory(inventory)
  const trialScope = robotSentenceInsertTrialScope === null ? null : validateSentenceInsertTrialScope(robotSentenceInsertTrialScope)
  const byId = new Map(inventory.map(row => [row.deviceId, row]))
  const sessions = new Map()
  const pending = new Map()
  let upgradeNumber = 0
  const enabled = byId.size > 0 || typeof authenticateIssued === 'function'
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024, perMessageDeflate: false })
  let closing = false
  const current = session => sessions.get(session.identity.deviceId) === session && session.socket.readyState === WebSocket.OPEN
  const insertSession = input => {
    const session = sessions.get(input.deviceId)
    return session?.hello && session.ready && current(session) && session.identity.tenantId === input.tenantId
      && !!session.roomId && session.roomId === input.roomId && session.id === input.sessionId ? session : null
  }
  const trialMatches = session => robotSentenceInsertEnabled === true && !!trialScope && !!session
    && session.identity.deviceId === trialScope.deviceId && session.identity.tenantId === trialScope.tenantId
    && session.roomId === trialScope.roomId
  const supportsInsert = session => !!session?.features.includes('sentence_insert_v1') || trialMatches(session)
  const trialEvent = (session, fields) => {
    const trial = trialMatches(session)
    if (trial || (production && robotSentenceInsertEnabled && supportsInsert(session))) {
      console.info(JSON.stringify({ event: trial ? 'robot_sentence_insert_trial' : 'robot_sentence_insert',
        timestamp: new Date().toISOString(), boardLast4: session.identity.deviceId.slice(-4), ...fields }))
    }
  }
  const send = (session, message) => {
    if (!current(session)) return false
    if (session.socket.bufferedAmount > 64 * 1024) { session.socket.terminate(); return false }
    session.socket.send(JSON.stringify(message), error => { if (error) session.socket.terminate() })
    return true
  }
  const error = (session, code, message) => send(session, { type: 'error', code, message })
  const reject = (socket, status) => {
    socket.once('error', () => socket.destroy())
    socket.end(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Forbidden'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  }
  const normalizeIp = ip => ip?.startsWith('::ffff:') ? ip.slice(7) : ip
  const upgrade = async (request, socket, head) => {
    if (request.url !== '/ws/livecast' || closing || !enabled) return reject(socket, 403)
    const peer = normalizeIp(socket.remoteAddress)
    // A forwarded header alone never grants TLS trust. The operator must name
    // the exact proxy peer, which must replace client-supplied forwarding headers.
    const secure = socket.encrypted === true || (tlsProxyAddresses.includes(peer) && request.headers['x-forwarded-proto'] === 'https')
    const local = ['127.0.0.1', '::1'].includes(peer)
    if (!secure && (production || !local)) return reject(socket, 403)
    const headers = request.headers
    const deviceId = headers['device-id']
    const bearer = typeof headers.authorization === 'string' ? /^Bearer ([A-Za-z0-9_-]{43,128})$/.exec(headers.authorization)?.[1] : null
    if (!bearer || typeof deviceId !== 'string' || !devicePattern.test(deviceId) || headers['device-code'] !== deviceCode(deviceId)
      || typeof headers['client-id'] !== 'string' || !UUID.test(headers['client-id'])) return reject(socket, 401)
    if (headers['protocol-version'] !== '1' || request.method !== 'GET' || headers.upgrade?.toLowerCase() !== 'websocket'
      || !/^[A-Za-z0-9+/]{22}==$/.test(headers['sec-websocket-key']) || !['13', '8'].includes(headers['sec-websocket-version'])) return reject(socket, 403)
    const order = ++upgradeNumber
    const presented = digest(bearer), installed = byId.get(deviceId)
    let identity
    if (installed) {
      if (timingSafeEqual(presented, Buffer.from(installed.tokenHash, 'hex'))) {
        identity = Object.freeze({ deviceId, deviceCode: installed.deviceCode, tenantId: installed.tenantId, name: installed.name })
      }
    } else if (authenticateIssued) {
      if (pending.size >= 32) return reject(socket, 403)
      pending.set(socket, { deviceId, order })
      const abandon = () => socket.destroy()
      socket.once('error', abandon)
      try {
        identity = await authenticateIssued(deviceId, presented.toString('hex'))
      } catch {
        return socket.destroy()
      } finally {
        socket.removeListener('error', abandon)
        pending.delete(socket)
      }
      if (closing || socket.destroyed || !socket.writable) return socket.destroy()
    }
    if (!identity || identity.deviceId !== deviceId || identity.deviceCode !== headers['device-code'] || !UUID.test(identity.tenantId)) return reject(socket, 401)
    const active = sessions.get(deviceId)
    if (active ? active.order > order || active.identity.tenantId !== identity.tenantId : sessions.size >= 256) return reject(socket, 403)
    wss.handleUpgrade(request, socket, head, ws => {
      // Database reads may finish out of arrival order. A later authenticated
      // upgrade supersedes earlier attempts even if it disconnects promptly.
      for (const [waiting, attempt] of pending) {
        if (attempt.deviceId === deviceId && attempt.order < order) waiting.destroy()
      }
      const previous = sessions.get(identity.deviceId)
      if (previous) {
        error(previous, 4004, 'device connected elsewhere')
        previous.socket.close(4004, 'replaced')
      }
      const session = { identity, order, socket: ws, id: `sess_${randomUUID()}`, clientId: headers['client-id'],
        hello: false, ready: false, features: [], insertStreams: new Map(), buttonEvents: new Set(), lastSeen: Date.now(), roomId: null, seq: 0, streams: new Set(), count: 0, window: Date.now() }
      sessions.set(identity.deviceId, session)
      const helloTimer = setTimeout(() => { if (!session.hello) ws.close(4003, 'hello required') }, 10000)
      helloTimer.unref()
      ws.on('error', () => {})
      ws.on('close', () => {
        clearTimeout(helloTimer)
        if (sessions.get(identity.deviceId) !== session) return
        sessions.delete(identity.deviceId)
        onDisconnect({ ...identity, sessionId: session.id, ready: session.ready })
      })
      ws.on('message', (bytes, binary) => {
        if (!current(session)) return
        if (Date.now() - session.window > 1000) { session.window = Date.now(); session.count = 0 }
        if (++session.count > 40 || binary) return ws.close(4003, 'invalid message rate or frame')
        let message
        try { message = JSON.parse(bytes.toString()) } catch { return ws.close(4003, 'invalid json') }
        if (!message || Array.isArray(message) || typeof message !== 'object' || typeof message.type !== 'string'
          || (message.device_id !== undefined && message.device_id !== identity.deviceId)) return ws.close(4003, 'invalid message')
        session.lastSeen = Date.now()
        if (!session.hello) {
          const features = helloFeatures(message.features)
          if (message.type !== 'hello' || message.version !== 1 || message.device_id !== identity.deviceId
            || message.device_code !== identity.deviceCode || message.client_id !== session.clientId || !features) return ws.close(4003, 'invalid hello')
          session.features = Object.freeze(features)
          session.hello = true
          clearTimeout(helloTimer)
          Promise.resolve(onHello({ ...identity, sessionId: session.id, advertisedFeatures: Object.freeze([...session.features]) }))
            .catch(() => { if (current(session)) ws.close(4005, 'sync unavailable') })
          return
        }
        if (message.type === 'pong' || message.type === 'status_report' || message.type === 'log') return
        if (message.type === 'legacy_event') {
          if (!session.ready || !session.roomId || !session.features.includes(LEGACY_FEATURE)) {
            return error(session, 4006, '设备尚未绑定直播间或不支持旧协议')
          }
          let event
          try {
            if (Object.keys(message).some(key => !['type', 'device_id', 'event'].includes(key))) throw new Error()
            event = validateLegacyEvent(message.event)
          } catch { return error(session, 4003, '无效的旧协议事件') }
          // Tenant, room and session identity always come from this authenticated,
          // currently bound connection, never from connector-controlled fields.
          Promise.resolve().then(() => onLegacyEvent?.({ ...identity, sessionId: session.id, roomId: session.roomId, event }))
            .catch(() => error(session, 4006, '旧协议事件处理失败'))
          return
        }
        if (message.type === 'point_selected' || message.type === 'stop_requested') {
          const stop = message.type === 'stop_requested'
          if ((stop && message.device_id !== identity.deviceId) || typeof message.point_id !== 'string' || !UUID.test(message.point_id)
            || ((stop || message.ts !== undefined) && (!Number.isSafeInteger(message.ts) || message.ts < 0))
            || (message.stream_id !== undefined && (typeof message.stream_id !== 'string' || !message.stream_id.length || message.stream_id.length > 128))) {
            return error(session, 4006, '无效的按键事件')
          }
          if (!session.ready || !session.roomId) return error(session, 4006, '设备尚未绑定直播间')
          const pointId = message.point_id.toLowerCase()
          const key = JSON.stringify([message.type, pointId, message.ts ?? Date.now()])
          if (session.buttonEvents.has(key)) return
          // Never evict a button event from a live session: a delayed duplicate
          // stop could otherwise cancel a later run of the very same point.
          if (session.buttonEvents.size >= 8192) return ws.close(4003, 'renew button session')
          session.buttonEvents.add(key)
          const input = { ...identity, roomId: session.roomId, pointId, sessionId: session.id, streamId: message.stream_id }
          const handler = message.type === 'point_selected' ? onSelect : onStopRequested
          Promise.resolve(handler?.(input)).catch(() => error(session, 4006, '按键操作失败，请重试'))
          return
        }
        if (insertReceiptTypes.has(message.type)) {
          if (!session.ready || !supportsInsert(session) || typeof message.stream_id !== 'string'
            || !insertStreamPattern.test(message.stream_id) || message.replay === true) return
          const stream = session.insertStreams.get(message.stream_id)
          // Ownership is established only by this server's dispatch on this
          // authenticated connection. Keep terminal IDs to suppress replays.
          if (!stream || stream.roomId !== session.roomId || stream.terminal) return
          trialEvent(session, { type: 'insert_received', receiptType: message.type, streamId: message.stream_id,
            hasReady: Object.hasOwn(message, 'ready'), hasActualEndMs: Object.hasOwn(message, 'actual_end_ms'),
            hasPlayedMs: Object.hasOwn(message, 'played_ms'), hasReason: Object.hasOwn(message, 'reason'),
            hasErrorCode: Object.hasOwn(message, 'error_code'), hasErrorMessage: Object.hasOwn(message, 'error_msg'),
            hasSentenceEndMs: Object.hasOwn(message, 'sentence_end_ms'), hasCurrentMs: Object.hasOwn(message, 'current_ms') })
          const receipt = { ...identity, roomId: stream.roomId, sessionId: session.id,
            streamId: message.stream_id, type: message.type, replay: false }
          const rejected = reason => trialEvent(session, { type: 'insert_rejected', receiptType: message.type,
            streamId: message.stream_id, rejection: reason })
          if (message.type === 'insert_ready') {
            if (message.ready !== true || stream.ready || stream.started) return rejected('invalid_or_duplicate_ready')
            receipt.ready = true
            stream.ready = true
          } else if (message.type === 'insert_started') {
            if (!validInsertMs(message.actual_end_ms) || stream.started) return rejected('invalid_or_duplicate_start')
            receipt.actualEndMs = message.actual_end_ms
            stream.started = true
          } else if (message.type === 'insert_finished') {
            const playedMs = stream.stopSent && !stream.started && message.reason === 'stopped' && message.played_ms === undefined
              ? 0 : message.played_ms
            if (!['completed', 'stopped', 'failed'].includes(message.reason) || !validInsertMs(playedMs)) return rejected('invalid_terminal')
            receipt.reason = message.reason
            receipt.playedMs = playedMs
            stream.terminal = true
          } else if (message.type === 'insert_failed') {
            if (stream.started) return rejected('failure_after_start')
            // This authenticated, owned, not-yet-started insertion has ended.
            // Diagnostic metadata cannot turn that terminal fact into a lost
            // receipt and later stop the unrelated narration on a timeout.
            const boundedCode = Number.isSafeInteger(message.error_code)
              && message.error_code >= -2147483648 && message.error_code <= 2147483647
            if (boundedCode) receipt.errorCode = message.error_code
            receipt.errorMessage = stream.stopSent ? 'Insertion cancelled'
              : insertErrors.get(receipt.errorCode) || 'Insertion preparation failed'
            const fieldType = value => value === undefined ? 'missing' : value === null ? 'null'
              : Array.isArray(value) ? 'array' : typeof value
            // The board's own reason is the only authoritative description of -5 style
            // codes we do not know. Keep it short and strip anything that looks like a
            // URL, token or header value before it reaches a log.
            const safeMessage = typeof message.error_msg === 'string'
              ? message.error_msg.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
                .replace(/[A-Za-z0-9_-]{32,}/g, '<token>').replace(/\s+/g, ' ').trim().slice(0, 120)
              : ''
            trialEvent(session, { type: 'insert_failure_diagnostic', streamId: message.stream_id,
              errorCodeType: fieldType(message.error_code), errorMessageType: fieldType(message.error_msg),
              ...(boundedCode && { errorCode: message.error_code }), knownErrorCode: insertErrors.has(receipt.errorCode),
              ...(safeMessage ? { deviceMessage: safeMessage } : {}),
              cancellation: stream.stopSent === true })
            // Device diagnostic text may contain URLs, credentials or markup.
            // Expose a bounded server-owned description instead of raw text.
            stream.terminal = true
          } else {
            if (stream.started || !validInsertMs(message.sentence_end_ms) || !validInsertMs(message.current_ms)
              || message.sentence_end_ms !== stream.sentenceEndMs) return rejected('invalid_skip')
            receipt.sentenceEndMs = message.sentence_end_ms
            receipt.currentMs = message.current_ms
            stream.terminal = true
          }
          trialEvent(session, { type: receipt.type, streamId: receipt.streamId, ready: receipt.ready,
            cueMs: stream.sentenceEndMs, actualEndMs: receipt.actualEndMs, currentMs: receipt.currentMs,
            reason: receipt.reason, playedMs: receipt.playedMs, errorCode: receipt.errorCode })
          Promise.resolve().then(() => onInsertReceipt?.(receipt)).catch(() => error(session, 4006, '插播回执处理失败'))
          return
        }
        if (['audio_started', 'audio_finished'].includes(message.type)) {
          if (typeof message.stream_id !== 'string' || message.stream_id.length > 128) return
          onReceipt({ ...identity, sessionId: session.id, streamId: message.stream_id, type: message.type, reason: message.reason,
            replay: !session.streams.has(message.stream_id),
            playedMs: Number.isSafeInteger(message.played_ms) && message.played_ms >= 0 ? message.played_ms : undefined,
            ...(message.completion_basis === 'estimated' ? { completionBasis: 'estimated' } : {}) })
          return
        }
        error(session, 4003, 'unsupported message')
      })
    })
  }
  server.on('upgrade', upgrade)
  const heartbeat = setInterval(() => {
    for (const session of sessions.values()) {
      if (Date.now() - session.lastSeen >= 45000) session.socket.terminate()
      else if (session.hello) send(session, { type: 'ping', ts: Date.now() })
    }
  }, 15000)
  heartbeat.unref()
  return {
    enabled,
    connectedIdentities(roomId) {
      return Array.from(sessions.values()).filter(session => roomId === undefined || session.roomId === roomId)
        .map(session => ({ ...session.identity, sessionId: session.id }))
    },
    online(deviceId) { const session = sessions.get(deviceId); return !!session?.ready && current(session) },
    sessionId(deviceId) { return sessions.get(deviceId)?.id },
    supportsSentenceInsert(input) { return supportsInsert(insertSession(input)) },
    // A board that advertises this can receive the sentence array with play_audio
    // and decide for itself when a clip may be inserted, instead of being told one
    // fixed sentence_end_ms by the server.
    supportsSentenceBoundaries(input) { return !!insertSession(input)?.features.includes('sentence_boundaries_v1') },
    sentenceInsertTrialOverride(input) {
      const session = insertSession(input)
      return trialMatches(session) && !session.features.includes('sentence_insert_v1')
    },
    businessError(input, code, message) {
      const session = sessions.get(input.deviceId)
      if (session?.id === input.sessionId && session.roomId === input.roomId) error(session, code, message)
    },
    sync(identity, binding, points, { force = false } = {}) {
      const session = sessions.get(identity.deviceId)
      if (!session?.hello || !current(session) || session.identity.tenantId !== identity.tenantId || (identity.sessionId && session.id !== identity.sessionId)) return false
      const roomId = binding?.room_id || null, roomName = binding?.name || null
      const bindingChanged = !session.ready || session.roomId !== roomId || session.roomName !== roomName
      const snapshot = binding ? points : []
      const fingerprint = JSON.stringify(snapshot)
      if (!bindingChanged && !force && session.pointsFingerprint === fingerprint) return true
      if (session.roomId !== roomId) {
        for (const stream of session.insertStreams.values()) stream.terminal = true
      }
      session.roomId = roomId
      session.roomName = roomName
      session.pointsFingerprint = fingerprint
      session.ready = true
      if (bindingChanged && !send(session, { type: 'hello_ack', session_id: session.id, server_time: Date.now(), heartbeat_interval: 15,
        bound: !!binding, room_id: roomId, room_name: roomName, device_name: session.identity.name })) return false
      return send(session, { type: 'points_sync', room_id: roomId, seq: binding ? ++session.seq : 0, points: snapshot })
    },
    async legacyCommand({ tenantId, roomId, deviceId, sessionId, message }) {
      const session = insertSession({ tenantId, roomId, deviceId, sessionId })
      if (!session) throw new Error('ROBOT_OFFLINE_OR_UNBOUND')
      if (!session.features.includes(LEGACY_FEATURE)) throw new Error('ROBOT_LEGACY_UNSUPPORTED')
      let command
      try { command = validateLegacyCommand(message) } catch { throw new Error('ROBOT_LEGACY_INVALID') }
      if (!send(session, { type: 'legacy_command', ...command })) throw new Error('ROBOT_DISPATCH_FAILED')
      return true
    },
    async play({ tenantId, roomId, deviceId, sessionId, signal, isCurrent, message }) {
      const session = sessions.get(deviceId)
      if (!session?.ready || !current(session) || session.identity.tenantId !== tenantId || session.roomId !== roomId
        || (sessionId && session.id !== sessionId)) throw new Error('ROBOT_OFFLINE_OR_UNBOUND')
      if (signal.aborted || !isCurrent()) return
      // Record dispatch on this connection: reconnect receipts are settlement
      // only even if the device does not send a replay marker.
      session.streams.add(message.stream_id)
      if (session.streams.size > 500) session.streams.delete(session.streams.values().next().value)
      if (!send(session, message)) throw new Error('ROBOT_DISPATCH_FAILED')
    },
    async stop({ tenantId, deviceId, sessionId, message }) {
      const session = sessions.get(deviceId)
      if (session?.identity.tenantId === tenantId && session.hello && (!sessionId || session.id === sessionId)) send(session, message)
    },
    async insert(input) {
      const session = insertSession(input), message = input.message
      const notSent = message => Object.assign(new Error(message), { code: 'ROBOT_INSERT_NOT_SENT' })
      if (!session) throw notSent('ROBOT_OFFLINE_OR_UNBOUND')
      if (!supportsInsert(session)) throw notSent('ROBOT_SENTENCE_INSERT_UNSUPPORTED')
      if (!message || typeof message.stream_id !== 'string' || !insertStreamPattern.test(message.stream_id)
        || !validInsertUrl(message.url) || !validInsertMs(message.sentence_end_ms)) throw notSent('ROBOT_INSERT_INVALID')
      if (input.signal?.aborted || (input.isCurrent && !input.isCurrent())) return false
      if (session.streams.has(message.stream_id) || session.insertStreams.has(message.stream_id)) throw notSent('ROBOT_INSERT_STREAM_REUSED')
      // Never evict IDs on a live connection, otherwise an old receipt or
      // repeated dispatch could acquire ownership of a newer insertion.
      if (session.insertStreams.size >= 8192) throw notSent('ROBOT_INSERT_SESSION_FULL')
      session.insertStreams.set(message.stream_id, { roomId: input.roomId, sentenceEndMs: message.sentence_end_ms,
        ready: false, started: false, terminal: false })
      if (!send(session, { type: 'insert_audio', stream_id: message.stream_id, url: message.url,
        sentence_end_ms: message.sentence_end_ms, interrupt: true })) throw new Error('ROBOT_DISPATCH_FAILED')
      trialEvent(session, { type: 'insert_audio', streamId: message.stream_id, cueMs: message.sentence_end_ms })
      return true
    },
    async stopInsert(input) {
      const session = insertSession(input)
      if (!session) throw new Error('ROBOT_OFFLINE_OR_UNBOUND')
      if (!supportsInsert(session)) throw new Error('ROBOT_SENTENCE_INSERT_UNSUPPORTED')
      const streamId = input.message?.stream_id, stream = session.insertStreams.get(streamId)
      if (!stream || stream.roomId !== input.roomId) throw new Error('ROBOT_INSERT_UNKNOWN_STREAM')
      if (stream.terminal || stream.stopSent) return
      if (!send(session, { type: 'stop_insert', stream_id: streamId })) throw new Error('ROBOT_DISPATCH_FAILED')
      trialEvent(session, { type: 'stop_insert', streamId })
      stream.stopSent = true
    },
    close() {
      closing = true
      clearInterval(heartbeat)
      server.removeListener('upgrade', upgrade)
      for (const socket of pending.keys()) socket.destroy()
      for (const session of sessions.values()) session.socket.terminate()
      sessions.clear()
      wss.close()
    },
  }
}
