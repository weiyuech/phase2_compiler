import WebSocket from 'ws'
import { normalizeLiveUrl } from './live-platforms.js'

import { WORKER_SOCKET, MAX_EVENT_BYTES, MAX_EVENTS_PER_SECOND, workerDiagnostics, workerToken } from './barrage-ipc.js'

// Douyin frames carry a numeric platform id; the DOM collector mints its own
// session-scoped ids. Both are opaque to the pipeline.
const isWorkerEventId = value => typeof value === 'string'
  && (/^\d{1,25}$/.test(value) || /^dom:[0-9a-f-]{8,64}:\d{1,10}$/i.test(value))

export class BarrageWorkerClient {
  constructor({ scope, pipeline, onStatus, socketPath = WORKER_SOCKET, token = process.env.BARRAGE_WORKER_TOKEN }) {
    Object.assign(this, { scope, pipeline, onStatus, socketPath, token: workerToken(token), diagnostics: {} })
  }
  getDiagnostics() { return this.diagnostics }
  start(value) {
    const target = normalizeLiveUrl(value)
    const number = Buffer.from(target).toString('base64url')
    const source = this.pipeline.startSource(this.scope)
    this.source = source
    const ws = new WebSocket(`ws+unix://${this.socketPath}:/collect/${number}`, {
      headers: { authorization: `Bearer ${this.token}` }, maxPayload: MAX_EVENT_BYTES,
      perMessageDeflate: false, handshakeTimeout: 5000,
    })
    this.ws = ws
    let watchdog
    const alive = () => {
      clearTimeout(watchdog)
      watchdog = setTimeout(() => ws.terminate(), 20000)
      watchdog.unref()
    }
    ws.on('open', alive)
    ws.on('ping', alive)
    let until = 0, count = 0
    ws.on('message', (data, binary) => {
      if (this.ws !== ws) return
      const now = Date.now()
      if (now >= until) { until = now + 1000; count = 0 }
      if (binary || ++count > 2 * MAX_EVENTS_PER_SECOND + 16) return ws.terminate()
      try {
        const message = JSON.parse(data)
        if (message.type === 'status' && ['connecting', 'watching', 'unavailable', 'disconnected'].includes(message.status)) {
          this.onStatus({ status: message.status, detail: typeof message.detail === 'string' ? message.detail.slice(0, 80) : null })
        } else if (message.type === 'diagnostics') {
          this.diagnostics = workerDiagnostics(message)
        } else if (message.type === 'comment' && isWorkerEventId(message.eventId) && typeof message.text === 'string' &&
            message.text.length <= 2000 && typeof message.nickname === 'string' && message.nickname.length <= 100 &&
            Number.isSafeInteger(message.occurredAt)) {
          void this.pipeline.ingest(source, { eventId: message.eventId, text: message.text, nickname: message.nickname,
            occurredAt: message.occurredAt, source: message.source === 'dom' ? 'dom' : 'websocket',
            honorLevel: message.honorLevel, fanLevel: message.fanLevel }).catch(() => {})
        } else ws.terminate()
      } catch { ws.terminate() }
    })
    ws.on('error', () => {})
    ws.once('close', () => {
      clearTimeout(watchdog)
      this.pipeline.stopSource(source)
      if (this.ws === ws) this.onStatus({ status: 'disconnected', detail: 'worker-unavailable' })
    })
  }
  stop() {
    if (this.source) this.pipeline.stopSource(this.source)
    this.source = null
    const ws = this.ws
    this.ws = null
    if (!ws || ws.readyState === WebSocket.CLOSED) return
    if (ws.readyState !== WebSocket.OPEN) { ws.terminate(); return }
    return new Promise(resolve => {
      const timeout = setTimeout(() => ws.terminate(), 10000)
      timeout.unref()
      ws.once('close', () => { clearTimeout(timeout); resolve() })
      ws.send('stop')
    })
  }
}
