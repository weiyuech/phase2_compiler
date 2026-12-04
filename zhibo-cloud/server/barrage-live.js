import { randomUUID } from 'node:crypto'
import { BarragePipeline } from './runtime/barrage-pipeline.js'
import { BARRAGE_WINDOW_CAPACITY, playBarrageReply } from './runtime/barrage-reply-window.js'
import { rankBarrageCandidates } from './barrage-recap-analysis.js'
import { BarrageRecaps, recordComment } from './recap-session.js'
import { workerToken } from './runtime/barrage-ipc.js'
import { BarrageWorkerClient } from './runtime/barrage-worker-client.js'
import { normalizeLiveUrl, platformLevels, platformTransport } from './runtime/live-platforms.js'
import { requireSet } from './profiles.js'
import { getProgram } from './programs.js'
import { liveRoomRoutes, liveRoomScope, roomMutationRoute } from './live-room-scope.js'
import { fail, id, object } from './validation.js'

const keyOf = ({ tenantId, roomId }) => JSON.stringify([tenantId, roomId])
const TERMINAL = new Set(['unavailable', 'disconnected'])
const DETAILS = {
  'browser-disconnected': '网页播放器已断开，弹幕监听已停止', 'output-changed': '本间播放输出已切换，弹幕监听已停止',
  stopped: '弹幕监听已停止', 'room-configuration-changed': '直播间设置已变更，请重新启动监听',
  'configuration-changed': '服务设置已变更，请重新启动监听', 'room-changed': '直播间已变更，请重新启动监听',
  'robot-disconnected': '机器人已断开，弹幕监听已停止', 'room-or-robot-unavailable': '直播间或机器人暂不可用，监听已停止',
  'server-shutdown': '服务正在关闭', 'collector-unavailable': '暂时无法读取直播间弹幕，请稍后重试',
  PUBLIC_NETWORK_REQUIRED: '直播间网络暂不可用，请联系平台检查',
  PUBLIC_CHAT_UNAVAILABLE: '暂时无法读取直播间弹幕，请确认直播已开始，或联系平台检查采集服务',
  PLAYWRIGHT_WEBSOCKET_ROUTING_REQUIRED: '弹幕采集服务尚未就绪，请联系平台',
  'worker-unavailable': '弹幕采集服务暂不可用，请稍后重试或联系平台',
  'frame-schema-unconfirmed': '暂时无法识别直播间弹幕，监听已停止',
  'barrage-websocket-unavailable': '暂未收到直播间弹幕连接，请确认直播已开始',
  'barrage-websocket-idle': '直播间弹幕连接长时间无响应，监听已停止',
}

/** Anonymous frame collection feeds only the selected live room output. */
export async function registerBarrageLive(app, { enabled = false, maxWorkers = 1, maxPerTenant = 1,
  collectorFactory, batchOptions = {},
  monitorIntervalMs = 5000, probeService } = {}) {
  if (!Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 16 ||
      !Number.isInteger(maxPerTenant) || maxPerTenant < 1 || maxPerTenant > maxWorkers) {
    throw new TypeError('Invalid barrage worker capacity')
  }
  if (enabled && !collectorFactory) {
    try {
      const token = workerToken(process.env.BARRAGE_WORKER_TOKEN)
      collectorFactory = options => new BarrageWorkerClient({ ...options, token })
    } catch {
      enabled = false
      app.log.error('Barrage collection disabled: invalid worker IPC credential')
    }
  }
  const workers = new Map(), recent = new Map(), pendingProbes = new Map()
  const recaps = new BarrageRecaps()
  const workerLimits = { maxWorkers, maxPerTenant, windowCapacity: BARRAGE_WINDOW_CAPACITY }
  let closing = false, checking = false
  const available = () => enabled && !!(app.robotRuntime?.capabilities.barrage || app.robotRuntime?.capabilities.browser)
  const capacityMessage = maxWorkers === 1 ? '当前试运行仅支持同时监听一个直播间，请先停止已开启的监听' : '实时弹幕连接已达容量上限，请先停止其他直播间'
  const connected = status => status.target === 'browser' ? status.browser?.connected : status.device?.online
  // A room driving an old robot over its own WS has no issued device; the
  // handshake status is meaningless there, so the link's heartbeat decides.
  const assertConnected = async scope => {
    const link = app.directLegacyRuntime?.connectionStatus?.(scope)
    if (link?.configured && link.online && link.heartbeatFresh) return
    const status = await app.robotRuntime.status(scope)
    if (connected(status) || (link?.configured && link.online)) return
    fail(409, link?.configured ? '机器人已配置，但还没有心跳，请检查电源与 WS 地址'
      : status.target === 'browser' ? '请先在本间连接网页播放器' : '请先绑定并连接机器人')
  }
  const room = ({ tenantId, roomId }) => app.database.withTenant(tenantId, tx => requireSet(tx, tenantId, roomId))
  // Name edits update the row timestamp but do not change the listener's
  // source or configuration. Retain checks for every other room field.
  const roomRevision = ({ name, updated_at, ...configuration }) => JSON.stringify(configuration)
  const snapshot = (entry, fallbackUrl) => {
    const diagnostics = entry?.collector?.getDiagnostics?.() || entry?.diagnostics || {}
    const url = entry?.url || fallbackUrl
    return { enabled: available(), transport: platformTransport(url) || 'websocket',
      // Which audience levels this room can actually filter on. The rules UI reads
      // the same answer from the program payload, before a session exists.
      levels: entry?.levels || platformLevels(url),
      status: entry?.status || 'stopped', ready: entry?.status === 'watching' && !entry?.cancelled, detail: entry?.publicDetail || DETAILS[entry?.detail] ||
        (entry?.status === 'watching' ? '弹幕监听已就绪，等待新的评论' : entry?.detail ? '弹幕连接已停止，请重新启动监听' : null),
      sessionId: entry?.sessionId || null, startedAt: entry?.startedAt || null,
      recap: entry ? recaps.offer(keyOf(entry), entry.sessionId) : null,
      updatedAt: entry?.updatedAt || null, lastCommentAt: entry?.lastCommentAt || null,
      // "Connected but quiet" is the symptom operators cannot diagnose: the list may be
      // empty because nobody commented, or because the page stopped delivering rows.
      silenceSeconds: entry?.status === 'watching' && (entry?.lastCommentAt || entry?.startedAt)
        ? Math.max(0, Math.floor((Date.now() - (entry.lastCommentAt || entry.startedAt)) / 1000)) : null,
      lastPlaybackStatus: entry?.lastPlaybackStatus || null,
      activity: { ...emptyActivity(), ...(entry?.activity || {}) },
      reasonCode: entry?.reasonCode || null,
      diagnostics,
      limits: entry?.limits || workerLimits,
      schemaVerified: diagnostics.decodedFrames > 0, hardwareVerified: false }
  }
  const remember = entry => {
    const key = keyOf(entry)
    recent.delete(key)
    const state = snapshot(entry)
    recent.set(key, { ...state, publicDetail: state.detail, tenantId: entry.tenantId, roomId: entry.roomId })
    while (recent.size > 200) recent.delete(recent.keys().next().value)
  }
  async function stopEntry(entry, reason = 'stopped', terminalStatus = 'stopped') {
    if (entry.stopping) return entry.stopping
    // Synchronous invalidation prevents a late provider result from dispatching.
    entry.cancelled = true
    entry.status = terminalStatus
    entry.detail = reason
    entry.reasonCode = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(reason) ? reason : null
    entry.updatedAt = new Date().toISOString()
    recaps.end(keyOf(entry), entry.recapBuffer)
    entry.recapBuffer = null
    entry.stopping = Promise.resolve().then(async () => {
      // Feature-specific cancellation also stops an already dispatched reply,
      // while allowing the saved stationary program to continue.
      await app.robotRuntime.stop?.({ tenantId: entry.tenantId, roomId: entry.roomId, source: 'barrage' }).catch(() => {})
      await entry.collector.stop({ silent: true })
      // A browser launch already in progress must close before releasing its slot.
      await entry.starting?.catch(() => {})
      await entry.collector.stop({ silent: true })
      remember(entry)
      if (workers.get(keyOf(entry)) === entry) workers.delete(keyOf(entry))
    })
    return entry.stopping
  }
  async function stopRoom({ tenantId, roomId, reason = 'stopped', sessionId }) {
    const key = keyOf({ tenantId, roomId })
    const entry = workers.get(key)
    if (sessionId && sessionId !== (entry || recent.get(key))?.sessionId) fail(409, '弹幕场次已变更，请刷新后重试')
    if (!sessionId) {
      pendingProbes.get(key)?.abort()
      pendingProbes.delete(key)
    }
    if (entry) await stopEntry(entry, reason)
    return snapshot(entry || recent.get(key))
  }
  async function stopTenant({ tenantId, reason = 'configuration-changed' }) {
    for (const [key, controller] of pendingProbes) if (JSON.parse(key)[0] === tenantId) {
      controller.abort()
      pendingProbes.delete(key)
    }
    await Promise.all([...workers.values()].filter(entry => entry.tenantId === tenantId).map(entry => stopEntry(entry, reason)))
  }
  const emptyActivity = () => ({ received: 0, handled: 0, failed: 0,
    skippedBusy: 0, skippedCooldown: 0, skippedLevel: 0, missingLevel: 0, skippedWindow: 0,
    noise: 0, duplicateText: 0, notSelected: 0, rankFailures: 0, filtered: 0, stopped: 0, abandoned: 0,
    duplicate: 0, expired: 0, invalid: 0 })
  // Every comment that reached the pipeline is counted, including the ones that are
  // dropped. Without this the UI could only say "已连接", and a room where 9 of 10
  // comments were skipped looked identical to a room with no comments at all.
  const countActivity = event => {
    const entry = workers.get(keyOf(event))
    if (!entry || entry.cancelled || (event.sessionId && entry.sessionId !== event.sessionId)) return
    const activity = entry.activity || (entry.activity = emptyActivity())
    switch (event.type) {
      // "Received" means a distinct comment reached us, whether or not it was answered.
      case 'barrage-received':
        activity.received++
        entry.lastCommentAt = new Date().toISOString()
        recordComment(entry.recapBuffer, event.text)
        break
      case 'barrage-handled': activity.handled++; break
      case 'barrage-error': activity.failed++; break
      case 'barrage-skipped':
        switch (event.reason) {
          case 'busy': activity.skippedBusy++; break
          case 'cooldown': activity.skippedCooldown++; break
          case 'level': activity.skippedLevel++; break
          case 'missing-level': activity.missingLevel++; break
          case 'capacity':
          case 'expired-window': activity.skippedWindow++; break
          case 'noise': activity.noise++; break
          case 'duplicate-text': activity.duplicateText++; break
          case 'unselected': activity.notSelected++; break
          case 'rank-failed': activity.rankFailures++; break
          case 'filtered': activity.filtered++; break
          case 'stopped': activity.stopped++; break
          case 'abandoned': activity.abandoned++; break
        }
        break
      case 'barrage-ignored':
        if (Object.hasOwn(activity, event.status)) activity[event.status]++
        break
      default: break
    }
  }
  const pipeline = new BarragePipeline({ maxSources: maxWorkers, rankCandidates: rankBarrageCandidates,
    ...batchOptions, emit: countActivity, handle: async (event, { signal, isCurrent, onPrepared }) => {
    const entry = workers.get(keyOf(event))
    if (!entry || entry.cancelled || entry.sessionId !== event.sessionId || !isCurrent()) return { status: 'abandoned' }
    const result = await playBarrageReply(app.robotRuntime, { tenantId: event.tenantId, roomId: event.roomId,
      source: 'barrage', text: event.text, nickname: event.nickname, named: entry.named === true, signal, onPrepared,
      isCurrent: () => isCurrent() && !entry.cancelled && workers.get(keyOf(event)) === entry })
    if (isCurrent() && !entry.cancelled) entry.lastPlaybackStatus = result?.status || 'unknown'
    return result
  } })
  async function start(scope) {
    if (closing) fail(503, '服务正在关闭')
    if (!available()) fail(409, '弹幕采集或播放服务尚未启用，请联系平台')
    const key = keyOf(scope)
    if (pendingProbes.has(key)) fail(409, '弹幕服务正在检查，请稍后重试')
    const controller = new AbortController()
    pendingProbes.set(key, controller)
    const assertActive = () => {
      if (closing) fail(503, '服务正在关闭')
      if (controller.signal.aborted || pendingProbes.get(key) !== controller) fail(409, '弹幕开启已取消')
    }
    try {
      const data = await room(scope)
      assertActive()
      // 称呼方式属于本间内容设置。保存设置会触发 onResponse 停止监听，因此启动时读一次即可。
      // 必须在容量检查之前读取：检查到占用名额之间不能再有 await，否则并发启动会超卖。
      const program = await app.database.withTenant(scope.tenantId, tx => getProgram(tx, scope.tenantId, scope.roomId, { allGroups: false }))
      assertActive()
      let url
      try { url = normalizeLiveUrl(data.live_url) } catch { fail(409, '请先保存有效的直播间地址') }
      // A level filter on a platform that never reports levels would discard every
      // comment as "missing-level". The saved setting is kept for when the room goes
      // back to a platform that does report them; only this session ignores it.
      const levels = platformLevels(url)
      const savedRules = program.barrageReplyRules
      const replyRules = { ...savedRules,
        honorAbove: levels.honor ? savedRules.honorAbove : null,
        fanAbove: levels.fan ? savedRules.fanAbove : null }
      const robot = await app.robotRuntime.status(scope)
      assertActive()
      await assertConnected(scope)
      const previous = workers.get(key)
      if (previous) {
        if (previous.cancelled) fail(409, '上次弹幕连接正在关闭，请稍后重试')
        return snapshot(previous)
      }
      if (workers.size >= maxWorkers || [...workers.values()].filter(entry => entry.tenantId === scope.tenantId).length >= maxPerTenant) {
        fail(429, capacityMessage)
      }
      if (probeService) {
        await probeService({ ...scope, kind: 'barrage', signal: controller.signal })
        assertActive()
        await assertConnected(scope)
        assertActive()
        if (workers.has(key)) return snapshot(workers.get(key))
      }
      // Another room may have occupied the last slot while this room was probing.
      if (workers.size >= maxWorkers || [...workers.values()].filter(entry => entry.tenantId === scope.tenantId).length >= maxPerTenant) {
        fail(429, capacityMessage)
      }
      const entry = { ...scope, target: robot.target || 'robot',
        deviceId: robot.device?.deviceId || app.directLegacyRuntime?.linkDeviceId?.({ tenantId: scope.tenantId, roomId: scope.roomId }),
        sessionId: randomUUID(), url, roomRevision: roomRevision(data),
        named: program.barrageNamed !== false, activity: emptyActivity(), levels,
        limits: { ...workerLimits, ...replyRules },
        status: 'connecting', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), cancelled: false }
      entry.collector = collectorFactory({ scope: { ...scope, sessionId: entry.sessionId,
        replyRules, knowledge: program.barrageKnowledge }, pipeline,
        onStatus: update => {
          if (entry.cancelled || workers.get(key) !== entry || update.status === 'stopped') return
          entry.status = update.status
          entry.detail = Object.hasOwn(DETAILS, update.detail) ? update.detail : null
          entry.updatedAt = new Date().toISOString()
          if (TERMINAL.has(update.status)) {
            const reasonCode = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(update.detail || '') ? update.detail : update.status
            app.log.warn({ collectorStatus: update.status, reasonCode }, 'Barrage collector stopped')
            void stopEntry(entry, reasonCode, update.status).catch(() => {})
          }
        } })
      assertActive()
      entry.recapBuffer = recaps.begin(key, entry.sessionId, program.barrageKnowledge)
      workers.set(key, entry)
      recent.delete(key)
      entry.starting = (async () => {
        // Recheck after reserving the slot, so a concurrent room edit cannot launch
        // a browser with the previous database address.
        const latest = await room(scope)
        if (entry.cancelled) return
        if (roomRevision(latest) !== entry.roomRevision) throw new Error('ROOM_CHANGED')
        return entry.collector.start(url)
      })()
      void entry.starting.catch(() => {
        if (!entry.cancelled) void stopEntry(entry, 'collector-unavailable', 'unavailable').catch(() => {})
      })
      return snapshot(entry)
    } finally {
      if (pendingProbes.get(key) === controller) pendingProbes.delete(key)
    }
  }
  app.decorate('barrageRuntime', { start, stopRoom, stopTenant, enabled: available(),
    isActive: scope => workers.get(keyOf(scope))?.cancelled === false,
    capabilities: { collector: available(), transports: ['websocket', 'dom'] } })
  const unsubscribe = app.robotRuntime?.subscribe?.(event => {
    if (event.type === 'playback') {
      const entry = event.roomId && workers.get(keyOf(event))
      if (entry && !entry.cancelled && event.source === 'barrage' && ['failed', 'unknown'].includes(event.status)) {
        entry.lastPlaybackStatus = 'failed'
        entry.updatedAt = new Date().toISOString()
      }
      return
    }
    if (event.type === 'stopped' && event.source) return
    if (['disconnected', 'reconnected', 'binding_changed', 'unbound'].includes(event.type)) {
      // A physical device reconnect must not tear down an independent webpage.
      for (const entry of workers.values()) {
        if (entry.tenantId !== event.tenantId || entry.target !== 'robot') continue
        if (entry.deviceId && event.deviceId && entry.deviceId !== event.deviceId) continue
        if (event.roomId && event.roomId !== entry.roomId) continue
        void stopEntry(entry, 'robot-disconnected').catch(() => {})
      }
      return
    }
    if (event.roomId) void stopRoom({ tenantId: event.tenantId, roomId: event.roomId,
      reason: event.type === 'browser-disconnected' ? event.type : 'room-configuration-changed' }).catch(() => {})
  })
  const auth = { preHandler: app.requireAuth }
  for (const prefix of liveRoomRoutes) {
    app.get(prefix + '/barrage', auth, async (request, reply) => {
      const scope = await liveRoomScope(app, request)
      // With no session yet, the answer still has to describe this room's platform.
      const selected = await room(scope)
      reply.header('Cache-Control', 'no-store')
      return snapshot(workers.get(keyOf(scope)) || recent.get(keyOf(scope)), selected.live_url)
    })
    app.post(prefix + '/barrage/start', { ...auth, config: { rateLimit: { max: 6, timeWindow: '1 minute' } } }, async request => {
      object(request.body, [])
      return start(await liveRoomScope(app, request))
    })
    app.post(prefix + '/barrage/stop', auth, async request => {
      object(request.body, ['sessionId'])
      const scope = await liveRoomScope(app, request)
      await room(scope)
      return stopRoom({ ...scope, sessionId: request.body.sessionId === undefined ? undefined : id(request.body.sessionId) })
    })
    app.post(prefix + '/barrage/recap', auth, async (request, reply) => {
      object(request.body, ['sessionId'], ['sessionId'])
      const scope = await liveRoomScope(app, request)
      reply.header('Cache-Control', 'no-store')
      return recaps.generate(keyOf(scope), id(request.body.sessionId))
    })
    app.post(prefix + '/barrage/recap/discard', auth, async (request, reply) => {
      object(request.body, ['sessionId'], ['sessionId'])
      const scope = await liveRoomScope(app, request)
      reply.header('Cache-Control', 'no-store')
      return recaps.discard(keyOf(scope), id(request.body.sessionId))
    })
  }
  app.addHook('onResponse', async (request, reply) => {
    if (!request.auth || reply.statusCode >= 400 || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) return
    // A handler that declared its change scope has already stopped only the
    // affected path. Unknown room mutations keep the conservative stop.
    if (request.roomProgramAffects) return
    const { path, tenantId } = roomMutationRoute(request)
    const match = /^\/api\/v1\/rooms\/([0-9a-f-]+)(?:\/(configuration|profiles|program|device|barrage-documents)(?:\/|$)|$)/i.exec(path)
    if (match && request.method === 'PATCH' && !match[2] && request.roomLiveUrlChanged !== true) return
    if (match) await stopRoom({ tenantId, roomId: match[1].toLowerCase(), reason: 'room-configuration-changed' })
  })
  // Also catch transport loss and database changes outside this HTTP process.
  const monitor = setInterval(async () => {
    if (checking || closing) return
    checking = true
    try {
      await Promise.all([...workers.values()].filter(entry => !entry.cancelled).map(async entry => {
        try {
          const data = await room(entry)
          if (roomRevision(data) !== entry.roomRevision) return await stopEntry(entry, 'room-changed')
          const robot = await app.robotRuntime.status(entry)
          if (robot.target && robot.target !== entry.target) await stopEntry(entry, 'output-changed')
          else if (!connected(robot)) await stopEntry(entry, entry.target === 'browser' ? 'browser-disconnected' : 'robot-disconnected')
        } catch { await stopEntry(entry, 'room-or-robot-unavailable') }
      }))
    } finally { checking = false }
  }, monitorIntervalMs)
  monitor.unref?.()
  app.addHook('preClose', async () => {
    for (const controller of pendingProbes.values()) controller.abort()
    pendingProbes.clear()
    closing = true
    clearInterval(monitor)
    if (typeof unsubscribe === 'function') unsubscribe()
    try {
      await Promise.all([...workers.values()].map(entry => stopEntry(entry, 'server-shutdown')))
    } finally {
      recaps.clear()
      recent.clear()
    }
  })
}
