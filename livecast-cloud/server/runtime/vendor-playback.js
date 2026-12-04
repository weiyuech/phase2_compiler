import { request } from 'node:http'
import { isAbsolute } from 'node:path'

const validId = id => typeof id === 'string' && /^[0-9A-F]{12}$/.test(id)
const validSession = id => typeof id === 'string' && id.length > 0 && id.length <= 128

/** The Unix socket belongs to the vendor process that owns the board sessions.
 * Its device list is never used to establish website tenant ownership. */
export function createVendorPlayback({ socketPath, onDisconnect, onReceipt }) {
  if (socketPath && !isAbsolute(socketPath)) throw new Error('Invalid VENDOR_ROBOT_PLAYBACK_SOCKET')
  let sessions = new Map(), cursor, inFlight, closed = false, available = false
  const requests = new Set()
  const activeStreams = new Map()
  let receiptTimer
  function endWatch(deviceId, streamId) {
    if (activeStreams.get(deviceId)?.streamId !== streamId) return
    activeStreams.delete(deviceId)
    if (!activeStreams.size) { clearInterval(receiptTimer); receiptTimer = null }
  }
  function watchReceipts(deviceId, message) {
    activeStreams.set(deviceId, { streamId: message.stream_id,
      until: Date.now() + (message.duration_ms || 600000) + 30000 })
    if (receiptTimer) return
    // One local socket poll serves all playing boards. Fall back to the
    // slower inventory heartbeat when no board is waiting on a receipt.
    receiptTimer = setInterval(() => {
      for (const [id, stream] of activeStreams) if (stream.until <= Date.now()) endWatch(id, stream.streamId)
      if (activeStreams.size) void refresh()
    }, 100)
    receiptTimer.unref()
  }
  function call(path, body, signal) {
    return new Promise((resolve, reject) => {
      const req = request({ socketPath, path, signal, method: body ? 'POST' : 'GET', agent: false,
        headers: body ? { 'content-type': 'application/json' } : {} }, response => {
        const chunks = []
        let size = 0
        response.on('error', reject)
        response.on('data', chunk => {
          size += chunk.length
          if (size > 2 * 1024 * 1024) req.destroy(new Error('Vendor bridge response too large'))
          else chunks.push(chunk)
        })
        response.on('end', () => {
          if (response.statusCode !== 200) return reject(new Error('Vendor bridge rejected request'))
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (error) { reject(error) }
        })
      })
      requests.add(req)
      const deadline = setTimeout(() => req.destroy(new Error('Vendor bridge timeout')), body ? 7500 : 2500)
      req.once('close', () => { clearTimeout(deadline); requests.delete(req) })
      req.once('error', reject)
      req.end(body ? JSON.stringify(body) : undefined)
    })
  }
  function replace(next, reset = false) {
    const previous = sessions
    sessions = next
    for (const [deviceId, sessionId] of previous) {
      if (reset || next.get(deviceId) !== sessionId) {
        endWatch(deviceId, activeStreams.get(deviceId)?.streamId)
        onDisconnect(deviceId, sessionId)
      }
    }
  }
  async function read() {
    try {
      const state = await call('/v1/state' + (cursor === undefined ? '' : '?after=' + cursor))
      if (closed) return
      if (!Number.isSafeInteger(state.cursor) || state.cursor < 0 || !Array.isArray(state.devices)
        || !Array.isArray(state.events)) throw new Error('Invalid vendor bridge state')
      const next = new Map()
      for (const { deviceId, sessionId } of state.devices) {
        if (!validId(deviceId) || !validSession(sessionId) || next.has(deviceId)) throw new Error('Invalid vendor bridge session')
        next.set(deviceId, sessionId)
      }
      const reset = state.reset === true || state.cursor < cursor
      replace(next, reset)
      available = true
      if (!reset && cursor !== undefined) {
        for (const event of state.events) {
          if (!event || !next.has(event.deviceId) || next.get(event.deviceId) !== event.sessionId || event.replay) continue
          if (event.type === 'audio_finished' && ['completed', 'stopped', 'failed'].includes(event.reason)) endWatch(event.deviceId, event.streamId)
          onReceipt(event)
        }
      }
      cursor = state.cursor
    } catch {
      available = false
      cursor = undefined
      replace(new Map())
    }
  }
  function refresh() {
    if (!socketPath || closed) return Promise.resolve()
    return inFlight ||= read().finally(() => { inFlight = null })
  }
  const timer = socketPath && setInterval(refresh, 750)
  timer?.unref?.()
  return {
    configured: !!socketPath,
    get available() { return available },
    sessionId: deviceId => sessions.get(deviceId),
    refresh,
    async play({ deviceId, sessionId, signal, isCurrent, message }) {
      if (closed || !sessionId || sessions.get(deviceId) !== sessionId) throw new Error('VENDOR_SESSION_CHANGED')
      if (signal.aborted || !isCurrent()) return
      watchReceipts(deviceId, message)
      try {
        const result = await call('/v1/play', { deviceId, sessionId, streamId: message.stream_id,
          url: message.url, durationMs: message.duration_ms, pointId: message.point_id }, signal)
        if (result?.ok !== true) throw new Error('VENDOR_PLAY_FAILED')
      } catch (error) {
        endWatch(deviceId, message.stream_id)
        throw error
      }
    },
    async stop({ deviceId, sessionId, message }) {
      if (closed || !sessionId || sessions.get(deviceId) !== sessionId) return
      const result = await call('/v1/stop', { deviceId, sessionId, streamId: message.stream_id })
      if (result?.ok !== true) throw new Error('VENDOR_STOP_FAILED')
      endWatch(deviceId, message.stream_id)
    },
    close() {
      closed = true
      clearInterval(timer)
      clearInterval(receiptTimer)
      activeStreams.clear()
      for (const req of requests) req.destroy(new Error('Vendor bridge closed'))
      sessions.clear()
      available = false
    },
  }
}
