import { createServer } from 'node:http'
import { createHash, timingSafeEqual, randomUUID } from 'node:crypto'
import { WebSocketServer, WebSocket } from 'ws'
import { MAX_EVENT_BYTES, MAX_EVENTS_PER_SECOND, workerDiagnostics, workerToken } from '../runtime/barrage-ipc.js'
import { normalizeLiveUrl } from '../runtime/live-platforms.js'

// The authenticated connection owns exactly one browser. Closing it revokes collection.
export function createCollectorServer({ token, collectorFactory }) {
  const expected = Buffer.from('Bearer ' + workerToken(token))
  const server = createServer({ maxHeaderSize: 4096, headersTimeout: 5000 }, (_, res) => res.writeHead(404).end())
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 512, perMessageDeflate: false })
  let occupied = false
  server.maxConnections = 8
  server.on('upgrade', (req, socket, head) => {
    const presented = Buffer.from(req.headers.authorization || '')
    // The path carries the canonical room URL, base64url encoded, so the worker can
    // accept both numeric Douyin rooms and alphanumeric Kuaishou ids without ever
    // treating the value as free text.
    const key = /^\/collect\/([A-Za-z0-9_-]{8,2048})$/.exec(req.url)?.[1]
    let target = null
    try { target = key ? normalizeLiveUrl(Buffer.from(key, 'base64url').toString('utf8')) : null } catch {}
    const reject = code => socket.end(`HTTP/1.1 ${code}\r\nConnection: close\r\n\r\n`)
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return reject('401 Unauthorized')
    if (!target || req.headers.origin) return reject('400 Bad Request')
    const roomId = createHash('sha256').update(target).digest('hex').slice(0, 16)
    if (occupied) return reject('503 Service Unavailable')
    sockets.handleUpgrade(req, socket, head, ws => {
      occupied = true
      const send = message => {
        if (ws.readyState !== WebSocket.OPEN) return
        if (ws.bufferedAmount > 64 * 1024) return ws.terminate()
        const data = JSON.stringify(message)
        if (Buffer.byteLength(data) <= MAX_EVENT_BYTES) ws.send(data)
      }
      let until = 0, count = 0
      let collector
      collector = collectorFactory({
        // The worker has no tenant identity, session token, or output address.
        scope: { tenantId: 'worker', roomId, sessionId: randomUUID(), generation: randomUUID() },
        target,
        pipeline: { startSource: scope => scope, stopSource() {}, ingest: (_, comment) => {
          const now = Date.now()
          if (now >= until) { until = now + 1000; count = 0 }
          if (++count <= MAX_EVENTS_PER_SECOND) send({ type: 'comment', eventId: comment.eventId, text: comment.text,
            nickname: comment.nickname, occurredAt: comment.occurredAt, source: comment.source === 'dom' ? 'dom' : 'websocket',
            honorLevel: comment.honorLevel, fanLevel: comment.fanLevel })
        } },
        onStatus: ({ status, detail }) => {
          if (status === 'stopped') return
          if (collector) send({ type: 'diagnostics', ...workerDiagnostics(collector.getDiagnostics?.() ?? {}) })
          send({ type: 'status', status, detail })
        },
      })
      const starting = Promise.resolve().then(() => collector.start(target)).catch(() => {
        send({ type: 'status', status: 'unavailable', detail: 'collector-unavailable' })
        ws.close()
      })
      let alive = true
      ws.on('pong', () => { alive = true })
      const monitor = setInterval(() => {
        if (!alive) return ws.terminate()
        alive = false
        ws.ping()
        send({ type: 'diagnostics', ...workerDiagnostics(collector.getDiagnostics()) })
      }, 5000)
      monitor.unref()
      let closing
      const stop = () => {
        if (closing) return closing
        clearInterval(monitor)
        closing = (async () => {
          try { await collector.stop({ silent: true }); await starting; await collector.stop({ silent: true }) }
          finally { occupied = false; if (ws.readyState === WebSocket.OPEN) ws.close() }
        })()
        return closing
      }
      ws.on('message', (data, binary) => {
        if (binary || data.toString() !== 'stop') return ws.terminate()
        void stop().catch(() => ws.terminate())
      })
      ws.on('error', () => {})
      ws.once('close', () => { void stop().catch(() => {}) })
    })
  })
  server.on('close', () => sockets.close())
  return server
}
