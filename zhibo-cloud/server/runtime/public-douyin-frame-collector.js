import { PublicWebCollector } from './public-web-collector.js'
import { allowedPlatformUrl } from './live-platforms.js'
import { decodeDouyinFrame, DOUYIN_FRAME_LIMITS } from './douyin-frame-decoder.js'

const MAX_SOCKETS = 8, MAX_FRAMES_PER_SECOND = 100, MAX_QUEUE = 64
// Real Douyin pages were measured taking 15-25s to boot before their push socket opens
// (2026-11-06), so a 30s observation window raced the page and reported
// barrage-websocket-unavailable on a live room. Keep a generous window; the idle check
// still catches a connection that goes quiet afterwards.
const OBSERVATION_TIMEOUT_MS = 75000, IDLE_TIMEOUT_MS = 60000

/** Anonymous, read-only browser-frame adapter. No DOM fallback and no robot link.
 * Instantiate with the same trusted scope and BarragePipeline as the DOM adapter.
 * Inherited browser creation and routing retain all anonymous/egress safeguards.
 */
export class PublicDouyinFrameCollector extends PublicWebCollector {
  getDiagnostics() {
    const blocked = this.blockedHosts?.size
      ? Object.fromEntries([...this.blockedHosts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10))
      : undefined
    return { ...this.frameState?.counts, ...(blocked ? { blockedHosts: blocked } : {}) }
  }
  async _attachPage(page, { current, source }) {
    const state = { startedAt: Date.now(), lastFrameAt: 0, sockets: new Map(), queuedBytes: 0, queuedFrames: 0,
      windowAt: Date.now(), windowFrames: 0, stopped: false,
      counts: { sockets: 0, frames: 0, decodedFrames: 0, comments: 0, ignoredFrames: 0,
        droppedFrames: 0, unsupportedMessages: 0, rejectedComments: 0, ingestErrors: 0 } }
    this.frameState = state
    const active = () => current() && !state.stopped && this.frameState === state
    state.onSocket = socket => {
      if (!active() || state.sockets.size >= MAX_SOCKETS) return
      // Read the browser's actual connection, never construct a signed endpoint.
      let platformRoomId
      try {
        if (!allowedPlatformUrl(socket.url(), { websocket: true })) return
        const url = new URL(socket.url())
        if (!url.hostname.endsWith('.douyin.com') || url.pathname !== '/webcast/im/push/v2/') return
        platformRoomId = url.searchParams.get('room_id')
        if (!/^\d{1,25}$/.test(platformRoomId || '')) return
      } catch { return }
      // Frames arrive in bursts while gunzip + protobuf decoding is asynchronous.
      // Dropping every frame that landed during a decode discarded 37 of 50 frames on an
      // active room (measured 2026-11-06), which loses real comments. Queue them instead
      // and drain strictly in arrival order, with a bounded backlog for backpressure.
      const queue = []
      let draining = false
      const drain = async () => {
        if (draining) return
        draining = true
        try {
          while (active() && queue.length) {
            const payload = queue.shift()
            state.queuedBytes -= payload.length
            state.queuedFrames--
            let result
            try { result = await decodeDouyinFrame(payload, { platformRoomId, startedAt: state.startedAt }) }
            catch { if (active()) state.counts.ignoredFrames++; continue }
            if (!active()) return
            if (result.status !== 'decoded') { state.counts.ignoredFrames++; continue }
            state.counts.decodedFrames++
            if (!state.ready) {
              state.ready = true
              this._status('watching', '已连接直播间弹幕，等待新的评论')
            }
            state.counts.unsupportedMessages += result.unsupportedMessages
            state.counts.rejectedComments += result.rejectedComments
            for (const comment of result.comments) {
              if (!active()) break
              state.counts.comments++
              // Dispatch without awaiting: pipeline owns deduplication, age, busy/cooldown
              // skipping and cancellation. Never block frame decoding on speech.
              try { Promise.resolve(this.pipeline.ingest(source, comment)).catch(() => { state.counts.ingestErrors++ }) }
              catch { state.counts.ingestErrors++ }
            }
          }
        } finally { draining = false }
      }
      const onFrame = ({ payload }) => {
        if (!active()) return
        const now = Date.now()
        state.counts.frames++
        state.lastFrameAt = now
        if (now - state.windowAt >= 1000) { state.windowAt = now; state.windowFrames = 0 }
        if (++state.windowFrames > MAX_FRAMES_PER_SECOND || !Buffer.isBuffer(payload) ||
            payload.length > DOUYIN_FRAME_LIMITS.frameBytes || state.queuedFrames >= MAX_QUEUE ||
            state.queuedBytes + payload.length > 4 * DOUYIN_FRAME_LIMITS.frameBytes) {
          state.counts.droppedFrames++
          return
        }
        state.queuedBytes += payload.length
        state.queuedFrames++
        queue.push(payload)
        void drain()
      }
      const onClose = () => {
        socket.off('framereceived', onFrame)
        socket.off('close', onClose)
        state.sockets.delete(socket)
        if (active() && !state.sockets.size) {
          state.ready = false
          this._status('connecting', '直播间弹幕连接已中断，正在重连')
        }
      }
      state.sockets.set(socket, { onFrame, onClose })
      state.counts.sockets++
      socket.on('framereceived', onFrame)
      socket.on('close', onClose)
    }
    page.on('websocket', state.onSocket)
  }
  async _watchPage(_page, { current }) {
    if (!current()) return { status: 'stopped' }
    const state = this.frameState
    this.healthTimer = setInterval(() => {
      if (!current() || this.frameState !== state) return
      const now = Date.now()
      if (!state.counts.decodedFrames && now - state.startedAt > OBSERVATION_TIMEOUT_MS) {
        this._disconnected(state.counts.frames ? 'frame-schema-unconfirmed' : 'barrage-websocket-unavailable')
      } else if (state.lastFrameAt && now - state.lastFrameAt > IDLE_TIMEOUT_MS) {
        this._disconnected('barrage-websocket-idle')
      }
    }, 5000)
    this.healthTimer.unref?.()
    return { status: state.ready ? 'watching' : 'connecting', transport: 'browser-websocket' }
  }
  async stop(options) {
    const state = this.frameState
    if (state) {
      state.stopped = true
      this.page?.off('websocket', state.onSocket)
      for (const [socket, { onFrame, onClose }] of state.sockets) {
        socket.off('framereceived', onFrame)
        socket.off('close', onClose)
      }
      state.sockets.clear()
    }
    await super.stop(options)
  }
}
