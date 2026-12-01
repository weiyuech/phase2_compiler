import { randomUUID } from 'node:crypto'

const ACTIVE = "('running','paused','unknown')"
const conflict = message => Object.assign(new Error(message), { statusCode: 409 })
const immediate = () => new Promise(resolve => setImmediate(resolve))

/** One in-memory runner per legacy device. A process lifetime owns a run; no
 * restart, reconnect, timeout, or duplicate event can replay a motion command. */
export function createLegacyTourRuntime(app, {
  now = Date.now, ackTimeoutMs = 5000, arrivalTimeoutMs = 180000,
  heartbeatTimeoutMs = 10000, transitMinMs = 800, robotRuntime = null,
} = {}) {
  const runners = new Map()
  let closed = false
  const keyOf = ({ tenantId, deviceId }) => JSON.stringify([tenantId, deviceId])
  const runtime = robotRuntime || (() => app.robotRuntime)
  const current = runner => !closed && runners.get(keyOf(runner)) === runner
  const running = runner => current(runner) && runner.state === 'running'
  const defer = (runner, operation) => setImmediate(() => {
    if (!runner) {
      void Promise.resolve().then(operation).catch(() => {})
      return
    }
    const pending = (runner.tasks || Promise.resolve()).then(() => Promise.resolve().then(operation))
    runner.tasks = pending.catch(async () => {
      if (current(runner)) await failRunner(runner, 'unknown', 'RUNTIME_ASYNC_FAILED').catch(() => {})
    })
  })

  // The maintenance function has no tenant data return and cannot be used to
  // read or resume another tenant's runs. It only fences interrupted records.
  void Promise.resolve().then(() => app.database.query('SELECT public.legacy_tour_mark_interrupted_runs()')).catch(() => {})

  async function persist(runner, state = runner.state, phase = runner.phase, error = '') {
    const values = [state, phase, runner.point?.id ?? null, error.slice(0, 500),
      runner.completionBasis ?? null, runner.tenantId, runner.roomId, runner.runId]
    const sql = `UPDATE legacy_tour_runs SET state=$1,phase=$2,current_point_id=$3,last_error=$4,
      completion_basis=CASE WHEN $5='estimated' OR completion_basis='estimated' THEN 'estimated'
        ELSE coalesce($5,completion_basis) END,
      updated_at=now(),ended_at=CASE WHEN $1 IN ('stopped','completed','failed') THEN coalesce(ended_at,now()) ELSE NULL END
      WHERE tenant_id=$6 AND room_id=$7 AND id=$8 AND state IN ${ACTIVE}`
    // start() is called before the API inserts its audit row. A bounded persistence
    // turn handles that window; it never retries a device command or playback.
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await app.database.withTenant(runner.tenantId, tx => tx.query(sql, values))
      if (result.rowCount || attempt) return
      await immediate()
    }
  }

  function clearWait(runner) {
    clearTimeout(runner.phaseTimer)
    clearTimeout(runner.transitTimer)
    runner.phaseTimer = null
    runner.transitTimer = null
  }

  function invalidatePlayback(runner) {
    const playback = runner.playback
    runner.playback = null
    playback?.controller.abort()
  }

  async function stopAudio(runner) {
    const active = runtime()
    if (!active?.stop) return
    for (const source of ['tour', 'transit']) {
      try {
        await active.stop({ tenantId: runner.tenantId, roomId: runner.roomId, source })
      } catch { /* Disconnect and shutdown remain fail-closed without a write. */ }
    }
  }

  async function failRunner(runner, state, code, { audio = true } = {}) {
    if (!current(runner)) return
    runner.state = state
    runner.phase = state
    runner.lastError = code
    clearWait(runner)
    clearInterval(runner.watchdog)
    invalidatePlayback(runner)
    runners.delete(keyOf(runner))
    if (audio) await stopAudio(runner)
    await persist(runner, state, state, code)
  }

  function armPhaseTimeout(runner, milliseconds, code) {
    clearTimeout(runner.phaseTimer)
    runner.phaseTimer = setTimeout(() => {
      if (!current(runner)) return
      // A missing arrival is not a failure: the robot may be stuck, off course,
      // or simply slow. Hold the run and let a person decide.
      if (code === 'GOAL_ARRIVAL_TIMEOUT') { void holdForDecision(runner, code).catch(() => {}); return }
      void failRunner(runner, 'unknown', code).catch(() => {})
    }, milliseconds)
    runner.phaseTimer.unref?.()
  }

  /** Stop where we are and wait for a human. Nothing advances on its own. */
  async function holdForDecision(runner, code) {
    if (!current(runner) || runner.state !== 'running') return
    clearTimeout(runner.phaseTimer)
    invalidatePlayback(runner)
    await stopAudio(runner)
    runner.phase = 'needs_decision'
    runner.decision = { code, since: new Date(now()).toISOString(), pointId: runner.point?.id ?? null }
    await persist(runner, 'running', 'needs_decision', code)
  }

  /** The four things a person can do when an arrival was never confirmed. */
  async function decide(identity, action) {
    const runner = runners.get(keyOf(identity))
    if (!runner) return { status: 'missing' }
    if (runner.phase !== 'needs_decision') return { status: 'stale' }
    if (!['retry', 'play-in-place', 'skip', 'stop'].includes(action)) return { status: 'invalid' }
    const decision = runner.decision
    runner.decision = null
    clearTimeout(runner.phaseTimer)
    if (action === 'stop') {
      await stop(identity)
      // stop() is deliberately storage-free; a decision must not leave the row
      // looking active, so it records the terminal state itself.
      await persist(runner, 'stopped', 'stopped')
      return { status: 'stopped', action, since: decision?.since }
    }
    if (action === 'retry') {
      runner.commandId = null
      runner.acknowledged = false
      runner.phase = 'navigating'
      await persist(runner, 'running', 'navigating')
      await navigate(runner)
      return { status: 'navigating', action }
    }
    if (action === 'play-in-place') {
      // Treat it as arrived: speak this point where the robot stands, then go on.
      runner.phase = 'speaking'
      await persist(runner, 'running', 'speaking')
      await playAudio(runner, 'tour')
      return { status: 'speaking', action }
    }
    // skip: discard this point's narration and move straight to the next point.
    runner.phase = 'speaking'
    await persist(runner, 'running', 'speaking')
    await advancePoint(runner)
    return { status: 'skipped', action }
  }

  function sessionStatus(context) {
    const status = runtime()?.legacyStatus?.(context)
    return status || { online: false, sessionId: null }
  }

  function sameSession(runner) {
    const status = sessionStatus(runner)
    return status.online === true && status.sessionId === runner.sessionId
  }

  function freshReady(runner, mapName) {
    const state = runner.robotState
    return state?.state === 'READY' && state.map_name === mapName && state.map_status === 'ready'
      && now() - state.receivedAt >= 0 && now() - state.receivedAt <= heartbeatTimeoutMs
  }

  async function isOnline(context) {
    // "Connected" means what it meant in the old app: an open socket *and* a
    // recent heartbeat. A silent socket must not advertise itself as usable.
    const status = runtime()?.connectionStatus?.(context)
    if (status) return status.online === true && status.heartbeatFresh === true
    return (await sessionStatus(context)).online === true
  }

  async function start(context) {
    if (closed) throw conflict('巡游运行时已关闭')
    const key = keyOf(context)
    if (runners.has(key)) throw conflict('此机器已有本地巡游任务')
    const status = await sessionStatus(context)
    if (status.online !== true || !status.sessionId) throw conflict('老机器不在线或尚未绑定当前直播间')
    if (runners.has(key)) throw conflict('此机器已有本地巡游任务')
    const runner = {
      ...context, key, sessionId: status.sessionId, state: 'running', phase: 'waiting_ready',
      points: null, point: null, index: 0, cycle: 0, commandId: null, acknowledged: false,
      playback: null, handledPlayback: new Set(), robotState: null, completionBasis: null,
      phaseTimer: null, transitTimer: null, watchdog: null, resumePhase: null, pendingArrival: false,
      visibilityAttempts: 0,
    }
    runners.set(key, runner)
    runner.watchdog = setInterval(() => {
      if (!current(runner) || !runner.robotState) return
      if (now() - runner.robotState.receivedAt > heartbeatTimeoutMs) {
        void failRunner(runner, 'unknown', 'HEARTBEAT_TIMEOUT').catch(() => {})
      }
    }, heartbeatTimeoutMs)
    runner.watchdog.unref?.()
    defer(runner, () => execute(runner))
    return { ok: true }
  }

  async function execute(runner) {
    if (!current(runner)) return
    try {
      if (!runner.points) {
        const data = await app.database.withTenant(runner.tenantId, async tx => {
          const route = (await tx.query(`SELECT * FROM legacy_tour_routes
            WHERE tenant_id=$1 AND room_id=$2 AND id=$3`, [runner.tenantId, runner.roomId, runner.routeId])).rows[0]
          const run = (await tx.query(`SELECT state FROM legacy_tour_runs
            WHERE tenant_id=$1 AND room_id=$2 AND id=$3`, [runner.tenantId, runner.roomId, runner.runId])).rows[0]
          if (!run) throw Object.assign(new Error('运行记录尚未可见'), { code: 'RUN_NOT_VISIBLE' })
          if (!route || route.status !== 'published' || route.version !== runner.version || !['running', 'paused'].includes(run.state)) {
            throw conflict('路线或运行记录已变化')
          }
          const points = (await tx.query(`SELECT p.*,EXISTS(SELECT 1 FROM legacy_tour_point_audio a
            WHERE a.tenant_id=p.tenant_id AND a.room_id=p.room_id AND a.robot_id=p.robot_id AND a.point_id=p.id) AS has_audio
            FROM legacy_tour_route_items i JOIN legacy_tour_points p ON p.tenant_id=i.tenant_id
              AND p.room_id=i.room_id AND p.robot_id=i.robot_id AND p.id=i.point_id
            WHERE i.tenant_id=$1 AND i.room_id=$2 AND i.robot_id=$3 AND i.route_id=$4 ORDER BY i.position`,
          [runner.tenantId, runner.roomId, runner.robotId, runner.routeId])).rows
          if (!points.length || points.length !== runner.pointIds.length
            || points.some((point, index) => point.id !== runner.pointIds[index] || !point.verified
              || (point.play_mode === 'tts' && !point.body.trim()) || (point.play_mode === 'mp3' && !point.has_audio))) {
            throw conflict('路线点位未通过启动复核')
          }
          const transit = (await tx.query(`SELECT tour_transit_enabled,tour_transit_text,
            EXISTS(SELECT 1 FROM room_flow_routes WHERE tenant_id=$1 AND room_id=$2 AND flow='tour' AND scene='transit' AND route='mp3') AS mp3
            FROM room_programs WHERE tenant_id=$1 AND room_id=$2`, [runner.tenantId, runner.roomId])).rows[0]
          return { points, repeatCount: route.repeat_count, transit }
        })
        if (!current(runner)) return
        runner.points = data.points
        runner.repeatCount = data.repeatCount
        runner.transit = {
          enabled: data.transit?.tour_transit_enabled === true,
          text: data.transit?.tour_transit_text ?? '',
        }
      }
      if (!running(runner) || runner.commandId || runner.phase !== 'waiting_ready') return
      runner.point = runner.points[runner.index]
      if (!freshReady(runner, runner.point.map_name)) {
        armPhaseTimeout(runner, heartbeatTimeoutMs, 'READY_TIMEOUT')
        await persist(runner, 'running', 'waiting_ready')
        return
      }
      await navigate(runner)
    } catch (error) {
      if (error?.code === 'RUN_NOT_VISIBLE' && runner.visibilityAttempts++ < 20 && current(runner)) {
        await new Promise(resolve => setTimeout(resolve, 10))
        if (current(runner)) return execute(runner)
      }
      if (current(runner)) await failRunner(runner, error?.statusCode === 409 ? 'failed' : 'unknown', 'START_VALIDATION_FAILED')
    }
  }

  async function navigate(runner) {
    if (!running(runner) || runner.commandId) return
    if (!sameSession(runner)) return failRunner(runner, 'unknown', 'SESSION_CHANGED')
    runner.point = runner.points[runner.index]
    if (!freshReady(runner, runner.point.map_name)) {
      runner.phase = 'waiting_ready'
      armPhaseTimeout(runner, heartbeatTimeoutMs, 'READY_TIMEOUT')
      await persist(runner, 'running', 'waiting_ready')
      return
    }
    runner.phase = 'navigating'
    runner.acknowledged = false
    runner.pendingArrival = false
    runner.commandId = randomUUID()
    runner.commandSent = false
    armPhaseTimeout(runner, ackTimeoutMs, 'GOAL_ACK_TIMEOUT')
    await persist(runner, 'running', 'navigating')
    if (!running(runner)) return
    const message = {
      command_id: runner.commandId, action: 'set_goal', map_name: runner.point.map_name,
      path_name: runner.point.path_name, goal_id: Number(runner.point.goal_id),
      goal_object: runner.point.goal_object || null,
    }
    try {
      // This flag is set before the transport await, so a concurrent resume can
      // never send the same goal twice.
      runner.commandSent = true
      await runtime().legacyCommand({ tenantId: runner.tenantId, roomId: runner.roomId,
        deviceId: runner.deviceId, sessionId: runner.sessionId, message })
    } catch {
      if (current(runner)) await failRunner(runner, 'unknown', 'GOAL_DISPATCH_UNKNOWN')
    }
  }

  function matchesGoal(runner, event) {
    return event.command_id === runner.commandId && event.map_name === runner.point?.map_name
      && event.path_name === runner.point?.path_name && String(event.goal_id) === String(runner.point?.goal_id)
      && (event.goal_object ?? '') === (runner.point?.goal_object ?? '')
  }

  async function startTransit(runner) {
    if (!running(runner) || runner.phase !== 'navigating' || !runner.acknowledged || !runner.transit?.enabled) return
    await playAudio(runner, 'transit', { text: runner.transit.text })
  }

  async function playAudio(runner, source, { text = '' } = {}) {
    if (!running(runner)) return
    const token = randomUUID()
    const controller = new AbortController()
    const playback = { token, source, controller, generation: null, streamId: null, startedAt: now() }
    runner.playback = playback
    try {
      const result = await runtime().play({
        tenantId: runner.tenantId, roomId: runner.roomId, deviceId: runner.deviceId,
        pointId: source === 'tour' ? runner.point.id : 'transit', source, text,
        playbackMode: 'repeat-one', signal: controller.signal,
        isCurrent: () => running(runner) && runner.playback?.token === token,
      })
      if (!current(runner) || runner.playback?.token !== token) return
      playback.generation = result?.generation ?? null
      playback.streamId = result?.streamId ?? null
      if (!result || ['failed', 'unknown', 'abandoned'].includes(result.status)) {
        await failRunner(runner, result?.status === 'failed' ? 'failed' : 'unknown', 'TOUR_PLAYBACK_FAILED')
        return
      }
      // This point is playing, so the next one can be prepared now: by the time
      // the robot arrives, every sentence of it is already in the cache.
      if (source === 'tour') prefetchNextPoint(runner)
    } catch {
      if (current(runner) && runner.playback?.token === token) await failRunner(runner, 'unknown', 'TOUR_PLAYBACK_FAILED')
    }
  }

  /** Warm the next point while this one speaks. A point played from an uploaded
   * file has nothing to synthesise, and the last point of a route has no next. */
  function prefetchNextPoint(runner) {
    const points = runner.points || []
    const next = points[runner.index + 1]
    if (!next || next.play_mode === 'mp3' || !String(next.body || '').trim()) return
    void Promise.resolve(runtime()?.prefetch?.({
      tenantId: runner.tenantId, roomId: runner.roomId, deviceId: runner.deviceId,
      pointId: next.id, source: 'tour', text: next.body, playbackMode: 'repeat-one',
    })).catch(() => {})
  }

  async function arrive(runner) {
    if (!running(runner) || runner.phase !== 'navigating' || !runner.acknowledged) return
    clearWait(runner)
    invalidatePlayback(runner)
    runner.phase = 'speaking'
    await persist(runner, 'running', 'speaking')
    await stopAudio(runner)
    if (!running(runner) || runner.phase !== 'speaking') return
    await playAudio(runner, 'tour')
  }

  async function handleLegacyEvent(input) {
    const runner = runners.get(keyOf(input))
    if (!runner || runner.sessionId !== input.sessionId || runner.roomId !== input.roomId) return
    const event = input.event
    if (event.type === 'robot_state') {
      runner.robotState = { ...event, receivedAt: now() }
      if (['navigating', 'speaking'].includes(runner.phase)
        && (event.state !== 'READY' || (runner.phase === 'navigating' && event.map_name !== runner.point?.map_name))) {
        await failRunner(runner, 'unknown', 'MAP_NOT_READY')
      } else if (running(runner) && runner.phase === 'waiting_ready' && freshReady(runner, runner.points?.[runner.index]?.map_name)) {
        await execute(runner)
      }
      return
    }
    if (event.type === 'error') {
      if (!event.command_id || event.command_id === runner.commandId) await failRunner(runner, 'unknown', 'LEGACY_DEVICE_ERROR')
      return
    }
    if (!matchesGoal(runner, event)) return
    if (event.type === 'goal_ack') {
      if (runner.phase !== 'navigating' || runner.acknowledged) return
      if (!event.accepted) return failRunner(runner, 'failed', 'GOAL_REJECTED')
      runner.acknowledged = true
      if (runner.state === 'paused') return
      armPhaseTimeout(runner, arrivalTimeoutMs, 'GOAL_ARRIVAL_TIMEOUT')
      await persist(runner, 'running', 'navigating')
      await startTransit(runner)
    } else if (event.type === 'navigation_failed') {
      if (runner.phase !== 'navigating') return
      await failRunner(runner, event.code === 'MAP_NOT_READY' ? 'unknown' : 'failed', 'NAVIGATION_FAILED')
    } else if (event.type === 'arrived') {
      if (runner.phase === 'needs_decision') {
        // The robot reported arrival late; the decision is no longer needed.
        runner.decision = null
        runner.phase = 'navigating'
      }
      if (runner.state === 'paused' && runner.resumePhase === 'navigating' && runner.acknowledged) {
        runner.pendingArrival = true
        return
      }
      await arrive(runner)
    }
  }

  function playbackIdentity(runner, state) {
    if (state.sessionId && state.sessionId !== runner.sessionId) return null
    const playback = runner.playback
    if (!playback || playback.source !== state.source) return null
    const identity = state.generation || state.streamId
    if (!identity || runner.handledPlayback.has(identity)) return null
    if (playback?.generation && playback.generation !== state.generation) return null
    if (playback?.streamId && playback.streamId !== state.streamId) return null
    return identity
  }

  async function handlePlaybackAdvance(state) {
    if (!['tour', 'transit'].includes(state.source)) return
    const runner = runners.get(keyOf(state))
    if (!runner) return
    const identity = playbackIdentity(runner, state)
    if (!identity) return
    if (['failed', 'unknown', 'abandoned'].includes(state.status)) {
      await failRunner(runner, state.status === 'failed' ? 'failed' : 'unknown', 'TOUR_PLAYBACK_FAILED')
      return
    }
    if (state.status && state.status !== 'completed') return
    runner.handledPlayback.add(identity)
    if (runner.handledPlayback.size > 256) runner.handledPlayback.delete(runner.handledPlayback.values().next().value)
    if (state.source === 'transit') return transitFinished(runner, state)
    if (!running(runner) || runner.phase !== 'speaking') return
    runner.completionBasis = state.completionBasis === 'estimated' ? 'estimated' : 'device'
    await advancePoint(runner)
  }

  async function transitFinished(runnerOrState, maybeState) {
    const runner = maybeState ? runnerOrState : runners.get(keyOf(runnerOrState))
    const state = maybeState || runnerOrState
    if (!runner || !running(runner) || runner.phase !== 'navigating' || !runner.acknowledged) return
    if (state && !playbackIdentity(runner, { ...state, generation: state.generation || state.streamId })) {
      // handlePlaybackAdvance already recorded this identity before calling us.
      if (!runner.handledPlayback.has(state.generation || state.streamId)) return
    }
    const startedAt = runner.playback?.startedAt ?? now()
    invalidatePlayback(runner)
    const wait = Math.max(0, transitMinMs - (now() - startedAt))
    clearTimeout(runner.transitTimer)
    runner.transitTimer = setTimeout(() => {
      if (!running(runner) || runner.phase !== 'navigating') return
      if (!sameSession(runner)) return void failRunner(runner, 'unknown', 'SESSION_CHANGED').catch(() => {})
      void startTransit(runner).catch(() => {})
    }, wait)
    runner.transitTimer.unref?.()
  }

  async function advancePoint(runner) {
    if (!running(runner) || runner.phase !== 'speaking') return
    clearWait(runner)
    invalidatePlayback(runner)
    runner.index++
    if (runner.index >= runner.points.length) {
      runner.index = 0
      runner.cycle++
    }
    if (runner.cycle >= runner.repeatCount) {
      runner.state = 'completed'
      runner.phase = 'completed'
      runners.delete(keyOf(runner))
      clearInterval(runner.watchdog)
      await persist(runner, 'completed', 'completed')
      return
    }
    runner.point = runner.points[runner.index]
    runner.commandId = null
    runner.commandSent = false
    runner.acknowledged = false
    runner.phase = 'waiting_ready'
    await execute(runner)
  }

  function runnerFor(context, { optional = false } = {}) {
    const runner = runners.get(keyOf(context))
    if (!runner || runner.runId !== context.runId) {
      if (optional) return null
      throw conflict('此运行记录不属于当前进程中的活动任务')
    }
    return runner
  }

  async function pause(context) {
    const runner = runnerFor(context)
    if (runner.state !== 'running') throw conflict('只有运行中的路线才能暂停')
    runner.resumePhase = runner.phase
    runner.state = 'paused'
    runner.phase = 'paused'
    clearWait(runner)
    invalidatePlayback(runner)
    defer(runner, async () => {
      await stopAudio(runner)
      if (runner.state === 'paused') await persist(runner, 'paused', 'paused')
    })
    return { ok: true, phase: 'paused' }
  }

  async function resume(context) {
    const runner = runnerFor(context)
    if (runner.state !== 'paused') throw conflict('只有已暂停路线才能继续')
    if (!sameSession(runner)) {
      defer(runner, () => failRunner(runner, 'unknown', 'SESSION_CHANGED'))
      throw conflict('机器人连接已变化，不能继续')
    }
    runner.state = 'running'
    runner.phase = runner.resumePhase || 'waiting_ready'
    const resumePhase = runner.phase
    runner.resumePhase = null
    defer(runner, async () => {
      if (!running(runner) || runner.phase !== resumePhase) return
      await persist(runner, 'running', resumePhase)
      if (resumePhase === 'speaking') return playAudio(runner, 'tour')
      if (resumePhase === 'waiting_ready') return execute(runner)
      if (resumePhase === 'navigating') {
        if (runner.pendingArrival) return arrive(runner)
        armPhaseTimeout(runner, runner.acknowledged ? arrivalTimeoutMs : ackTimeoutMs,
          runner.acknowledged ? 'GOAL_ARRIVAL_TIMEOUT' : 'GOAL_ACK_TIMEOUT')
        if (runner.acknowledged) await startTransit(runner)
      }
    })
    return { ok: true, phase: runner.phase }
  }

  async function skip(context) {
    const runner = runnerFor(context)
    if (runner.state !== 'running') throw conflict('只有运行中的路线才能跳过')
    if (runner.phase !== 'speaking') throw conflict('导航中不能跳过；停止音频不等于停止底盘运动')
    invalidatePlayback(runner)
    defer(runner, async () => {
      await runtime()?.stop?.({ tenantId: runner.tenantId, roomId: runner.roomId, source: 'tour' })
      if (running(runner) && runner.phase === 'speaking') await advancePoint(runner)
    })
    return { ok: true }
  }

  async function stop(context) {
    const runner = runnerFor(context, { optional: true })
    if (!runner) return { ok: true, phase: 'stopped' }
    runner.state = 'stopped'
    runner.phase = 'stopped'
    clearWait(runner)
    clearInterval(runner.watchdog)
    invalidatePlayback(runner)
    runners.delete(keyOf(runner))
    defer(null, () => stopAudio(runner))
    return { ok: true, phase: 'stopped' }
  }

  async function disconnect(identity) {
    const runner = runners.get(keyOf(identity))
    if (!runner || (identity.sessionId && runner.sessionId !== identity.sessionId)) return
    clearInterval(runner.watchdog)
    await failRunner(runner, 'unknown', 'DEVICE_DISCONNECTED', { audio: false })
  }

  async function configurationChanged({ tenantId, roomId }) {
    const selected = [...runners.values()].filter(runner => runner.tenantId === tenantId && runner.roomId === roomId)
    await Promise.all(selected.map(async runner => {
      clearInterval(runner.watchdog)
      await failRunner(runner, 'unknown', 'CONFIGURATION_CHANGED')
    }))
  }

  async function bindingChanged(identity) {
    const runner = runners.get(keyOf(identity))
    if (!runner) return
    clearInterval(runner.watchdog)
    await failRunner(runner, 'unknown', 'ROOM_BINDING_CHANGED')
  }

  async function close() {
    if (closed) return
    closed = true
    const selected = [...runners.values()]
    runners.clear()
    await Promise.all(selected.map(async runner => {
      clearWait(runner)
      clearTimeout(runner.phaseTimer)
      clearInterval(runner.watchdog)
      invalidatePlayback(runner)
      runner.state = 'unknown'
      runner.phase = 'unknown'
      await persist(runner, 'unknown', 'unknown', 'RUNTIME_CLOSED').catch(() => {})
    }))
  }

  return {
    isOnline, start, pause, resume, stop, skip, decide,
    handleLegacyEvent, handlePlaybackAdvance, advance: handlePlaybackAdvance,
    transitFinished, disconnect, configurationChanged, bindingChanged, close,
  }
}
