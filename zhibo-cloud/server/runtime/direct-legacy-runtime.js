import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { LegacyProtocolTracker, validateLegacyCommand, validateLegacyEvent } from './legacy-protocol.js'
import { decodeLegacyMp3, downloadLegacyAudio, legacyPcmFrameBytes, legacyPcmMessage } from './legacy-audio.js'
import { createSpeechArbiter } from './speech-arbiter.js'

const DEVICE = /^[0-9A-F]{12}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const RECONNECT_MS = 5000
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(Object.assign(new Error('AbortError'), { name: 'AbortError' }))
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort)
    resolve()
  }, ms)
  timer.unref?.()
  function onAbort() {
    clearTimeout(timer)
    reject(Object.assign(new Error('AbortError'), { name: 'AbortError' }))
  }
  signal?.addEventListener('abort', onAbort, { once: true })
})

function runtimeError(code, message) {
  return Object.assign(new Error(message), { code })
}

/** Parse the operator-owned robot map. It is deliberately not a web form: the
 * URL is part of the private 有人 network path and never reaches a browser. */
export function parseDirectLegacyConfig(data) {
  const rows = Array.isArray(data) ? data : data?.robots
  if (!Array.isArray(rows) || rows.length > 256) throw new Error('Invalid legacy robot config')
  const seen = new Set()
  return rows.map(row => {
    if (!row || !DEVICE.test(row.deviceId) || !UUID.test(row.tenantId) || !UUID.test(row.roomId)
      || seen.has(row.deviceId)) throw new Error('Invalid legacy robot config')
    seen.add(row.deviceId)
    let url = null
    if (row.url !== undefined && row.url !== null && row.url !== '') {
      if (typeof row.url !== 'string' || Buffer.byteLength(row.url) > 2048) throw new Error('Invalid legacy robot URL')
      let parsed
      try { parsed = new URL(row.url) } catch { throw new Error('Invalid legacy robot URL') }
      if (!['ws:', 'wss:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) {
        throw new Error('Invalid legacy robot URL')
      }
      url = parsed.href
    }
    let port = null
    if (row.port !== undefined && row.port !== null && row.port !== '') {
      port = Number(row.port)
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid legacy robot port')
    }
    if (!url && !port) throw new Error('Legacy robot needs a URL or port')
    if (url && port) throw new Error('Legacy robot URL and port are mutually exclusive')
    const host = row.host ?? '127.0.0.1'
    if (!isIP(host)) throw new Error('Invalid legacy robot host')
    return Object.freeze({
      deviceId: row.deviceId, tenantId: row.tenantId.toLowerCase(), roomId: row.roomId.toLowerCase(),
      url, port, host, name: typeof row.name === 'string' && row.name.length <= 80 ? row.name : row.deviceId,
    })
  })
}

/**
 * A direct old-app WS backend. One link exists per configured robot; no cloud
 * device handshake, no /ws/livecast outer transport, no MP3 URL sent to a robot.
 * Audio is prepared in-process, decoded to 16 kHz mono PCM, and written to the
 * original WS as bounded 640-byte frames.
 */
export async function createDirectLegacyRuntime(app, {
  configPath = process.env.LEGACY_ROBOT_CONFIG_PATH || '',
  config = null,
  loadConfig = null,
  prepareAudio,
  fetchImpl = fetch,
  spawnImpl,
  ffmpegPath = process.env.LEGACY_FFMPEG_PATH || 'ffmpeg',
  WebSocketImpl = WebSocket,
  reconnectMs = RECONNECT_MS,
  now = () => Date.now(),
} = {}) {
  if (!prepareAudio) throw new Error('prepareAudio is required for direct legacy playback')
  // One speaker lease for every source in this runtime, shared across rooms.
  const arbiter = createSpeechArbiter()
  // A prefetch produces the finished segment — rewritten text included — and
  // hands it to the play that follows. It is never re-prepared.
  const preparedStash = new Map()
  const stashKey = context => JSON.stringify([context.tenantId, context.roomId,
    context.source, context.pointId || '', context.text || ''])
  const stashTtlMs = 5 * 60 * 1000
  const readConfig = async () => {
    if (loadConfig) {
      const rows = await loadConfig()
      const accepted = []
      for (const row of rows) {
        try { accepted.push(...parseDirectLegacyConfig([row])) } catch { /* Ignore invalid persisted rows. */ }
      }
      return accepted
    }
    if (config) return parseDirectLegacyConfig(config)
    if (configPath) return parseDirectLegacyConfig(JSON.parse(await readFile(configPath, 'utf8')))
    return []
  }
  const entries = new Map()
  let closed = false

  function entryFor({ tenantId, roomId, deviceId }) {
    const entry = entries.get(deviceId)
    if (!entry || entry.config.tenantId !== tenantId?.toLowerCase() || entry.config.roomId !== roomId?.toLowerCase()) return null
    return entry
  }

  function identity(entry) {
    return { tenantId: entry.config.tenantId, roomId: entry.config.roomId, deviceId: entry.config.deviceId }
  }

  function emit(entry, event) {
    const validated = validateLegacyEvent(event)
    void Promise.resolve(app.legacyTourRuntime?.handleLegacyEvent?.({ ...identity(entry), sessionId: entry.sessionId, event: validated }))
      .catch(() => {})
  }

  function open(entry) {
    if (closed || entry.stopped || entry.socket || !entry.config.url) return
    let socket
    try {
      socket = new WebSocketImpl(entry.config.url, { perMessageDeflate: false, maxPayload: 64 * 1024 })
    } catch {
      scheduleReconnect(entry)
      return
    }
    entry.socket = socket
    entry.generation++
    const generation = entry.generation
    socket.on('open', () => {
      if (closed || entry.stopped || entry.socket !== socket || entry.generation !== generation) {
        try { socket.terminate() } catch {}
        return
      }
      entry.sessionId = `sess_${randomUUID()}`
      entry.tracker = new LegacyProtocolTracker({ now })
    })
    socket.on('message', bytes => {
      if (closed || entry.socket !== socket || entry.generation !== generation || !entry.tracker) return
      let events
      try { events = entry.tracker.handle(bytes) } catch { return }
      for (const event of events) emit(entry, event)
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      if (entry.socket !== socket || entry.generation !== generation) return
      const sessionId = entry.sessionId
      entry.socket = null
      entry.sessionId = null
      entry.tracker = null
      for (const playback of entry.playbacks.values()) playback.controller.abort()
      entry.playbacks.clear()
      if (sessionId) void Promise.resolve(app.legacyTourRuntime?.disconnect?.({ ...identity(entry), sessionId })).catch(() => {})
      scheduleReconnect(entry)
    })
  }

  function scheduleReconnect(entry) {
    if (closed || entry.stopped || !entry.config.url || entry.reconnectTimer) return
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null
      open(entry)
    }, reconnectMs)
    entry.reconnectTimer.unref?.()
  }

  // Listening mode is for deployments where the old robot or 有人 client dials
  // a dedicated local port. Each configured robot owns one isolated port.
  async function listen(entry) {
    if (closed || entry.stopped || !entry.config.port) return
    const wss = new WebSocketServer({ host: entry.config.host, port: entry.config.port, maxPayload: 64 * 1024 })
    entry.wss = wss
    wss.on('error', () => {})
    wss.on('connection', socket => {
      if (closed || entry.stopped) return void socket.terminate()
      if (entry.socket) return void socket.terminate()
      entry.socket = socket
      entry.generation++
      const generation = entry.generation
      entry.sessionId = `sess_${randomUUID()}`
      entry.tracker = new LegacyProtocolTracker({ now })
      socket.on('message', bytes => {
        if (entry.socket !== socket || entry.generation !== generation || !entry.tracker) return
        let events
        try { events = entry.tracker.handle(bytes) } catch { return }
        for (const event of events) emit(entry, event)
      })
      socket.on('error', () => {})
      socket.on('close', () => {
        if (entry.socket !== socket || entry.generation !== generation) return
        const sessionId = entry.sessionId
        entry.socket = null
        entry.sessionId = null
        entry.tracker = null
        for (const playback of entry.playbacks.values()) playback.controller.abort()
        entry.playbacks.clear()
        if (sessionId) void Promise.resolve(app.legacyTourRuntime?.disconnect?.({ ...identity(entry), sessionId })).catch(() => {})
      })
    })
  }

  function retire(entry) {
    if (!entry) return
    entry.stopped = true
    if (entry.sessionId) {
      void Promise.resolve(app.legacyTourRuntime?.disconnect?.({ ...identity(entry), sessionId: entry.sessionId })).catch(() => {})
    }
    clearTimeout(entry.reconnectTimer)
    for (const playback of entry.playbacks.values()) playback.controller.abort()
    entry.playbacks.clear()
    try { entry.socket?.terminate() } catch {}
    try { entry.wss?.close() } catch {}
    if (entry.socket) entry.socket = null
    entries.delete(entry.config.deviceId)
  }

  function makeEntry(row) {
    return {
      config: row, socket: null, sessionId: null, tracker: null, generation: 0,
      reconnectTimer: null, stopped: false, playbacks: new Map(),
    }
  }

  async function sync() {
    if (closed) return { robots: 0 }
    const rows = await readConfig()
    const next = new Map(rows.map(row => [row.deviceId, row]))
    for (const [deviceId, entry] of entries) {
      const wanted = next.get(deviceId)
      if (!wanted || wanted.url !== entry.config.url || wanted.port !== entry.config.port) retire(entry)
    }
    for (const [deviceId, row] of next) {
      if (entries.has(deviceId)) continue
      const entry = makeEntry(row)
      entries.set(deviceId, entry)
      if (entry.config.url) open(entry)
      else void listen(entry).catch(() => {})
    }
    return { robots: entries.size }
  }

  function legacyStatus(context) {
    const entry = entryFor(context)
    if (!entry || !entry.socket || entry.socket.readyState !== 1 || !entry.sessionId) {
      return { online: false, sessionId: null }
    }
    return { online: true, sessionId: entry.sessionId }
  }

  /** Read-only health view modeled on the old app's Live Monitor: the socket
   * must be open and a valid heartbeat must be recent. No command is sent. */
  function connectionStatus(context) {
    const entry = entryFor(context)
    const status = { online: false, heartbeatFresh: false, sessionId: null, state: 'UNKNOWN',
      mapName: null, mapStatus: null, battery: null, pathName: null, goalId: null,
      goalStatus: null, objectStatus: null, heartbeatAgeMs: null }
    if (!entry || !entry.socket || entry.socket.readyState !== 1 || !entry.sessionId || !entry.tracker) return status
    const snapshot = entry.tracker.snapshot()
    const heartbeat = entry.tracker.lastHeartbeat
    const age = snapshot.lastHeartbeatAt === null ? null : now() - snapshot.lastHeartbeatAt
    const heartbeatFresh = age !== null && age >= 0 && age <= entry.tracker.heartbeatTimeoutMs
    return {
      online: true,
      heartbeatFresh,
      sessionId: entry.sessionId,
      // The tracker only re-evaluates READY on inbound frames, so a silent
      // socket can still hold a stale READY. Never report a state we cannot
      // back with a fresh heartbeat.
      state: heartbeatFresh ? snapshot.state || 'UNKNOWN' : 'UNKNOWN',
      mapName: heartbeat?.map?.name ?? null,
      mapStatus: heartbeat?.map?.status ?? null,
      battery: heartbeat?.system?.battery ?? null,
      pathName: heartbeat?.task?.path_file ?? null,
      goalId: heartbeat?.task?.goal_id ?? null,
      goalStatus: heartbeat?.task?.goal_status ?? null,
      objectStatus: heartbeat?.task?.object_status ?? null,
      heartbeatAgeMs: age,
    }
  }

  async function waitForConnection(context, { timeoutMs = 8000 } = {}) {
    const deadline = now() + timeoutMs
    let status
    do {
      status = connectionStatus(context)
      if (status.online && status.heartbeatFresh) return { ok: true, status }
      await new Promise(resolve => setTimeout(resolve, 200))
    } while (now() < deadline)
    // A heartbeat may have landed during the last sleep; re-read before failing.
    status = connectionStatus(context)
    if (status.online && status.heartbeatFresh) return { ok: true, status }
    return { ok: false, status,
      reason: status.online ? '已连接，但未收到机器人心跳' : '机器人未连接或尚未建立 WS 会话' }
  }

  async function legacyCommand(context) {
    const entry = entryFor(context)
    if (!entry || !entry.socket || entry.socket.readyState !== 1 || !entry.tracker) {
      throw runtimeError('ROBOT_OFFLINE', 'Old robot is not connected')
    }
    if (context.sessionId && context.sessionId !== entry.sessionId) {
      throw runtimeError('SESSION_CHANGED', 'Old robot session changed')
    }
    let started
    try {
      const command = validateLegacyCommand({ ...context.message, type: 'legacy_command' })
      started = entry.tracker.start(command)
    } catch (error) {
      throw runtimeError(error?.code || 'LEGACY_COMMAND_INVALID', 'Legacy command rejected')
    }
    for (const event of started.events || []) emit(entry, event)
    if (!started.wire) return { sent: false }
    entry.socket.send(JSON.stringify(started.wire), error => {
      if (error && entry.socket?.readyState === 1) entry.socket.terminate()
    })
    return { sent: true }
  }

  /** The only place audio is written to a robot socket. Both the tour player and
   * the coordinator gateway go through here, so pacing, boundaries, and abort
   * handling cannot drift apart. Returns the terminal status. */
  async function streamFrames(entry, pcm, { boundaries: declared, source, playback, signal,
    isPreemptRequested, isCurrent }) {
    const boundaries = Array.isArray(declared)
      ? declared.filter(Number.isFinite).map(Number).sort((a, b) => a - b) : []
    let nextBoundary = 0
    let previousSentAt = null
    for (let offset = 0, seq = 1; offset < pcm.length; offset += legacyPcmFrameBytes, seq++) {
      const positionMs = (seq - 1) * 20
      while (nextBoundary < boundaries.length && boundaries[nextBoundary] <= positionMs) nextBoundary++
      // A boundary is the only place this stream may yield. Cutting mid-frame
      // clicks on the robot's speaker, so the last three frames fade out.
      if (nextBoundary < boundaries.length && boundaries[nextBoundary] <= positionMs + 20
        && isPreemptRequested?.() === true) {
        await fadeOut(entry, pcm, offset, seq, signal)
        return 'preempted'
      }
      if (signal.aborted || isCurrent?.() === false || entry.playbacks.get(source) !== playback) return 'abandoned'
      const delay = previousSentAt === null ? 0 : Math.max(0, previousSentAt + 20 - now())
      if (delay) await sleep(delay, signal)
      if (signal.aborted || entry.socket?.readyState !== 1) return 'abandoned'
      while (entry.socket.bufferedAmount > 64 * 1024) {
        if (signal.aborted) return 'abandoned'
        await sleep(20, signal)
      }
      const frame = Buffer.from(pcm.buffer, pcm.byteOffset + offset, Math.min(legacyPcmFrameBytes, pcm.length - offset))
      entry.socket.send(JSON.stringify(legacyPcmMessage(frame, seq)))
      previousSentAt = now()
    }
    return 'completed'
  }

  /** Three frames of decreasing gain — about 60 ms — so a cut is heard as a
   * fade rather than a click. Best effort: a closed socket simply ends it. */
  async function fadeOut(entry, pcm, offset, seq, signal) {
    const gains = [1, 0.55, 0.2]
    for (let index = 0; index < gains.length; index++) {
      if (signal?.aborted || entry.socket?.readyState !== 1) return
      const start = offset + index * legacyPcmFrameBytes
      if (start >= pcm.length) return
      const slice = Buffer.from(pcm.buffer, pcm.byteOffset + start,
        Math.min(legacyPcmFrameBytes, pcm.length - start))
      for (let i = 0; i + 1 < slice.length; i += 2) {
        const scaled = Math.round(slice.readInt16LE(i) * gains[index])
        slice.writeInt16LE(Math.max(-32768, Math.min(32767, scaled)), i)
      }
      try { entry.socket.send(JSON.stringify(legacyPcmMessage(slice, seq + index))) } catch { return }
      if (index < gains.length - 1) await sleep(20, signal).catch(() => {})
    }
  }

  /** Play an already-prepared audio URL — the coordinator's play_audio envelope.
   * Returns immediately; the terminal status is reported through onFinish so the
   * caller's loop can advance without waiting for the audio to finish. */
  async function playPreparedUrl(context) {
    const entry = entryFor(context)
    if (!entry || !entry.socket || entry.socket.readyState !== 1 || !entry.sessionId) {
      context.onFinish?.('abandoned')
      return { status: 'abandoned' }
    }
    const source = ['stationary', 'point', 'barrage', 'tour', 'transit'].includes(context.source)
      ? context.source : 'point'
    const generation = randomUUID()
    const streamId = context.streamId || `stream_${randomUUID()}`
    const controller = new AbortController()
    const playback = { controller, source, generation, streamId, socket: entry.socket }
    entry.playbacks.set(source, playback)
    const onAbort = () => controller.abort()
    context.signal?.addEventListener('abort', onAbort, { once: true })
    let finished = false
    const finish = status => {
      if (finished) return
      finished = true
      context.signal?.removeEventListener('abort', onAbort)
      if (entry.playbacks.get(source) === playback) entry.playbacks.delete(source)
      context.onFinish?.(status)
    }
    void (async () => {
      try {
        // A caller that already holds assembled 16 kHz PCM skips both the download
        // and the decoder: the bytes it passes are exactly what the robot gets.
        const pcm = context.pcm
          ? Buffer.from(context.pcm)
          : await decodeLegacyMp3(await downloadLegacyAudio(context.url,
            { fetchImpl, signal: controller.signal }), { spawnImpl, ffmpegPath, signal: controller.signal })
        if (controller.signal.aborted || entry.socket !== playback.socket) return finish('abandoned')
        finish(await streamFrames(entry, pcm, {
          boundaries: context.boundaries, source, playback, signal: controller.signal,
          isPreemptRequested: context.isPreemptRequested, isCurrent: context.isCurrent,
        }))
      } catch {
        finish(controller.signal.aborted ? 'stopped' : 'failed')
      }
    })()
    return { status: 'dispatched', generation, streamId }
  }

  /** Prepare a segment without playing it, so the next one starts without a
   * provider round-trip. Every sentence lands in the cache; the assembled buffer
   * is thrown away. A failed prefetch costs time, never correctness. */
  async function prefetch(context) {
    if (!prepareAudio) return { prepared: false }
    const key = stashKey(context)
    try {
      const prepared = await prepareAudio({
        tenantId: context.tenantId, roomId: context.roomId, deviceId: context.deviceId,
        pointId: context.pointId, source: context.source, text: context.text || '',
        playbackMode: context.playbackMode || 'repeat-one', pcm: true, prefetch: true,
        signal: context.signal, isCurrent: () => !context.signal?.aborted,
      })
      // Keep the whole result: the rewrite is inside it, so the following play
      // never calls the model a second time for the same segment.
      preparedStash.set(key, { prepared, at: now() })
      return { prepared: true }
    } catch {
      return { prepared: false }
    }
  }

  /** True when this room is configured to drive an old robot over its own WS. */
  function hasLink(context) {
    const entry = entryFor(context)
    return Boolean(entry?.config?.url)
  }

  /** The robot identity a legacy room reports as, so callers that key on a
   * device id (barrage workers, receipts) have something stable to use. */
  function linkDeviceId(context) {
    return entryFor(context)?.config?.deviceId || null
  }

  /** Play one sentence per lease. Before each sentence the job acquires the
   * speaker; after it, the boundary re-arbitrates. A barrage reply can take the
   * next sentence, but never cuts the one in flight. This is the old app model. */
  async function playSentences(entry, { units, source, playback, signal, isCurrent }) {
    const role = source === 'barrage' ? 'barrage' : source === 'transit' ? 'transit' : 'cruise'
    const job = arbiter.createJob({ role, kind: 'tts', signal })
    try {
      for (let index = 0; index < units.length; index++) {
        const granted = await job.acquire()
        if (!granted || signal.aborted || entry.socket !== playback.socket) return 'abandoned'
        const status = await streamFrames(entry, units[index], { source, playback, signal, isCurrent })
        if (status !== 'completed') return status
        // The cursor has already advanced; a ready higher-priority reply joins
        // this same arbitration pass.
        job.boundary(index < units.length - 1)
      }
      return 'completed'
    } finally {
      job.finish()
    }
  }

  async function play(context) {
    const entry = entryFor(context)
    if (!entry || !entry.socket || entry.socket.readyState !== 1 || !entry.sessionId) {
      return { generation: randomUUID(), streamId: `stream_${randomUUID()}`, status: 'abandoned' }
    }
    // Keep barrage as its own source: the arbiter needs it to win at a
    // sentence boundary. Collapsing it to tour would make a reply a peer of
    // the narration it is meant to interrupt.
    const source = ['transit', 'barrage', 'stationary', 'point'].includes(context.source) ? context.source : 'tour'
    const generation = randomUUID()
    const streamId = `stream_${randomUUID()}`
    const controller = new AbortController()
    const playback = { controller, source, generation, streamId, socket: entry.socket }
    entry.playbacks.set(source, playback)
    const onAbort = () => controller.abort()
    context.signal?.addEventListener('abort', onAbort, { once: true })
    let billed = null
    const finish = status => {
      context.signal?.removeEventListener('abort', onAbort)
      if (entry.playbacks.get(source) === playback) entry.playbacks.delete(source)
      // Tour playback does not pass through the playback coordinator, so it owns
      // its own metering. Settle exactly once, with the time actually played.
      if (billed) {
        const playedMs = Math.max(0, Math.round(now() - billed.startedAt))
        void Promise.resolve(app.billing?.progress?.({ tenantId: entry.config.tenantId,
          streamId: billed.streamId, playedMs, terminal: true, reason: status })).catch(() => {})
      }
      void Promise.resolve(app.legacyTourRuntime?.handlePlaybackAdvance?.({
        ...identity(entry), sessionId: context.sessionId || entry.sessionId, source, generation, streamId,
        status, completionBasis: status === 'completed' ? 'estimated' : undefined,
      })).catch(() => {})
    }
    void (async () => {
      try {
        const key = stashKey({ ...context, source })
        const stashed = preparedStash.get(key)
        preparedStash.delete(key)
        const prepared = stashed && now() - stashed.at <= stashTtlMs
          ? stashed.prepared
          : await prepareAudio({
            tenantId: entry.config.tenantId, roomId: entry.config.roomId, deviceId: entry.config.deviceId,
            pointId: source === 'tour' ? context.pointId : 'transit', source, text: context.text || '',
            playbackMode: context.playbackMode || 'repeat-one', signal: controller.signal,
            isCurrent: () => !controller.signal.aborted && context.isCurrent?.() !== false
              && entry.playbacks.get(source) === playback && entry.socket === playback.socket,
          })
        // The caller needs the prepared audio's real duration and route to bill
        // and to decide pacing; it cannot know them before preparation.
        context.onPrepared?.({
          durationMs: Number.isFinite(prepared.durationMs) ? prepared.durationMs : null,
          route: prepared.route === 'mp3' ? 'mp3' : 'tts',
          url: prepared.deviceUrl || prepared.url,
        })
        // Same rate as stationary: the category comes from how the audio was made.
        if (app.billing) {
          try {
            const budget = await app.billing.begin({ tenantId: entry.config.tenantId,
              roomId: entry.config.roomId, deviceId: entry.config.deviceId, streamId,
              category: prepared.route === 'mp3' ? 'mp3' : 'tts',
              durationMs: Number.isFinite(prepared.durationMs) ? Math.max(1, Math.round(prepared.durationMs)) : 1,
              transport: 'legacy' })
            if (budget?.terminal) return finish('failed')
            billed = { streamId, startedAt: now() }
          } catch {
            return finish('failed')
          }
        }
        let status
        if (Array.isArray(prepared.units) && prepared.units.length) {
          status = await playSentences(entry, { units: prepared.units, source, playback,
            signal: controller.signal, isCurrent: context.isCurrent })
        } else {
          const pcm = prepared.pcm
            ? Buffer.from(prepared.pcm)
            : await decodeLegacyMp3(await downloadLegacyAudio(prepared.deviceUrl || prepared.url,
              { fetchImpl, signal: controller.signal }), { spawnImpl, ffmpegPath, signal: controller.signal })
          if (controller.signal.aborted || !entry.socket || entry.socket !== playback.socket) return finish('abandoned')
          status = await streamFrames(entry, pcm, {
            boundaries: context.boundaries, source, playback, signal: controller.signal,
            isPreemptRequested: context.isPreemptRequested, isCurrent: context.isCurrent,
          })
        }
        finish(status)
      } catch {
        finish('failed')
      }
    })()
    return { generation, streamId, status: 'dispatched' }
  }

  async function stop({ tenantId, roomId, source }) {
    const known = ['tour', 'transit', 'stationary', 'point', 'barrage']
    const checkSource = known.includes(source) ? source : null
    for (const entry of entries.values()) {
      if (entry.config.tenantId !== tenantId?.toLowerCase() || entry.config.roomId !== roomId?.toLowerCase()) continue
      for (const [key, playback] of entry.playbacks) {
        if (!checkSource || key === checkSource) playback.controller.abort()
      }
    }
    return { ok: true }
  }

  async function close() {
    if (closed) return
    closed = true
    for (const entry of entries.values()) {
      entry.stopped = true
      clearTimeout(entry.reconnectTimer)
      for (const playback of entry.playbacks.values()) playback.controller.abort()
      entry.playbacks.clear()
      try { entry.socket?.terminate() } catch {}
      try { entry.wss?.close() } catch {}
    }
  }

  await sync()
  return { legacyStatus, connectionStatus, waitForConnection, legacyCommand, hasLink, linkDeviceId, play, playPreparedUrl, prefetch, stop, sync, close, entries, arbiter }
}
