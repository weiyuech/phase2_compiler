import { randomUUID } from 'node:crypto'
import { isBrowser } from './browser-output.js'
import { NativeSentenceInsertion } from './native-sentence-insertion.js'

const scopeKey = ({ tenantId, deviceId }) => JSON.stringify([tenantId, deviceId])
const requiredId = value => typeof value === 'string' && value.length > 0 && value.length <= 128
const receiptWindowMs = durationMs => (durationMs ?? 60000) + 30000
// Elapsed time must come from a monotonic clock. Date.now() follows the wall
// clock, so an NTP step or a manual adjustment makes `now - hintAt` jump and the
// derived playback position with it. performance.now() never decreases and is
// not subject to adjustments (MDN: Performance.now vs Date.now).
const monotonicNow = () => globalThis.performance?.now?.() ?? Date.now()

function robotFailure(state, playedMs, error) {
  const reported = Number.isSafeInteger(playedMs) && playedMs >= 0
  const expected = Number.isFinite(state.durationMs)
  const diagnostics = {
    ...(expected && { durationMs: state.durationMs }),
    ...(reported && { playedMs }),
    audioStarted: state.startedAt !== undefined,
    mediaAccess: state.mediaAccess ? { head: state.mediaAccess.head === true, get: state.mediaAccess.get === true } : null,
  }
  const detail = error === 'ROBOT_ZERO_PLAYED' ? '机器人回报播放时长为 0 毫秒，请检查设备后重试。' :
    `机器人回报播放失败。${reported ? `设备回报已播放 ${playedMs} 毫秒。` : '设备未回报已播放时长。'}${expected ? `音频预计时长为 ${state.durationMs} 毫秒。` : ''}`
  return { error, diagnostics, detail }
}

/** Gateway must check signal/isCurrent immediately before writing to its transport.
 * Authorization belongs at the API boundary; scopes here must come from authenticated context.
 * Each process must have exclusive ownership of the devices it coordinates.
 */
export class PlaybackCoordinator {
  constructor({ gateway, prepareAudio, billing, pcmFor, emit = () => {}, diagnose = () => {}, onAdvance = () => {}, now = monotonicNow,
    maxDevices = 256, maxArchive = 500, dedupMs = 2000, robotSentenceInsertEnabled = false, insertCancelTimeoutMs = 3000,
    minInsertLeadMs, insertDefaultLeadMs = 0 } = {}) {
    if (!gateway?.play || !prepareAudio) throw new TypeError('gateway.play and prepareAudio are required')
    Object.assign(this, { gateway, prepareAudio, billing, pcmFor, emit, diagnose, onAdvance, now, maxDevices, maxArchive, dedupMs })
    this.devices = new Map()
    this.archive = []
    this.retired = new Map()
    this.lastStops = new Map()
    this.nativeInsert = new NativeSentenceInsertion(this, { enabled: robotSentenceInsertEnabled, cancelTimeoutMs: insertCancelTimeoutMs,
      defaultLeadMs: insertDefaultLeadMs, ...(minInsertLeadMs === undefined ? {} : { minLeadMs: minInsertLeadMs }) })
  }

  _emit(event) {
    if (event.type === 'playback' && !event.nativeInsertion && event.source === 'stationary'
      && ['stopped', 'failed', 'unknown', 'abandoned'].includes(event.status)) {
      const key = scopeKey(event)
      this.lastStops.delete(key)
      this.lastStops.set(key, { ...event, stoppedAt: this.now() })
      if (this.lastStops.size > this.maxArchive) this.lastStops.delete(this.lastStops.keys().next().value)
    }
    try { this.emit(event) } catch {}
  }
  _diagnostic(event, state, fields = {}) {
    try { this.diagnose({ event, boardLast4: state.deviceId.slice(-4), streamId: state.streamId,
      source: state.source, ...fields }) } catch {}
  }
  lastStop(scope) {
    const stop = this.lastStops.get(scopeKey(scope))
    return stop && (!scope.roomId || stop.roomId === scope.roomId) ? { ...stop } : null
  }
  _archive(event) {
    this.archive.push({ ...event, archivedAt: this.now() })
    if (this.archive.length > this.maxArchive) this.archive.splice(0, this.archive.length - this.maxArchive)
  }

  _retire(state) {
    clearTimeout(state.budgetTimer)
    if (!state.streamId) return
    this.retired.set(state.streamId, state)
    if (this.retired.size > this.maxArchive) this.retired.delete(this.retired.keys().next().value)
  }

  _meter(state, { playedMs, terminal = false, reason } = {}) {
    if (!this.billing || !state.billed) return Promise.resolve()
    const reported = Number.isSafeInteger(playedMs) && playedMs >= 0
    const completedDuration = terminal && reason === 'completed' && state.startedAt !== undefined && Number.isSafeInteger(state.durationMs)
    const position = reported ? playedMs : completedDuration ? state.durationMs : state.playedMs || 0
    state.playedMs = Math.max(state.playedMs || 0, Math.min(position, state.durationMs ?? 86400000, state.allowedDurationMs ?? Infinity))
    const cumulative = state.playedMs
    state.billingPending = (state.billingPending || Promise.resolve()).then(() => this.billing.progress({
      tenantId: state.tenantId, streamId: state.streamId, playedMs: cumulative, terminal, reason,
    })).then(async result => {
      if (!terminal && result?.terminal && (result.exhausted || cumulative < (state.durationMs ?? Infinity))) {
        state.billingError = 'BILLING_INSUFFICIENT'
        if (state.stopForBilling) { await state.stopForBilling(); return result }
        if (this.nativeInsert.get(state)) { await this.nativeInsert.failClosed(this.nativeInsert.get(state), state.billingError); return result }
        await this.gateway.stop?.({ tenantId: state.tenantId, deviceId: state.deviceId,
          transport: state.transport, sessionId: state.sessionId,
          message: { type: 'stop_audio', stream_id: state.streamId, reason: 'user_cancel' } })
        this._emit({ type: 'playback', ...this.snapshot(state), status: 'stopped', error: state.billingError })
      }
      return result
    })
    // Keep the rejection observable to receiptAsync/select while avoiding an
    // unhandled promise for transports using the legacy synchronous method.
    state.billingPending.catch(() => {
      state.billingError = 'BILLING_SETTLEMENT_FAILED'
      if (state.stopForBilling) { void state.stopForBilling().catch(() => {}); return }
      if (this.nativeInsert.get(state)) { void this.nativeInsert.failClosed(this.nativeInsert.get(state), state.billingError).catch(() => {}); return }
      Promise.resolve(this.gateway.stop?.({ tenantId: state.tenantId, deviceId: state.deviceId, transport: state.transport, sessionId: state.sessionId,
        message: { type: 'stop_audio', stream_id: state.streamId, reason: 'user_cancel' } })).catch(() => {})
      this._emit({ type: 'playback', ...this.snapshot(state), status: 'failed', error: state.billingError,
        detail: '播放计费暂时无法确认，播报已停止，请稍后重试。' })
    })
    return state.billingPending
  }

  _budget(state) {
    if (!this.billing || isBrowser(state.deviceId) || !Number.isSafeInteger(state.allowedDurationMs)
      || state.allowedDurationMs >= state.durationMs || state.budgetTimer || state.nativePaused) return
    state.budgetTimer = setTimeout(() => {
      if (this.devices.get(scopeKey(state)) !== state || state.status !== 'playing') return
      state.budgetExhausted = true
      state.billingError = 'BILLING_INSUFFICIENT'
      if (this.nativeInsert.get(state)) { void this.nativeInsert.failClosed(this.nativeInsert.get(state), state.billingError).catch(() => {}); return }
      // A robot cannot pause its server timer during buffering. Do not infer
      // consumption here: its authenticated stop receipt supplies actual time.
      Promise.resolve(this.gateway.stop?.({ tenantId: state.tenantId, deviceId: state.deviceId,
        transport: state.transport, sessionId: state.sessionId,
        message: { type: 'stop_audio', stream_id: state.streamId, reason: 'user_cancel' } })).catch(() => {})
      this._emit({ type: 'playback', ...this.snapshot(state), status: 'stopped', error: 'BILLING_INSUFFICIENT',
        detail: '余额不足，播报已停止，请充值后继续。' })
    }, Math.max(0, state.allowedDurationMs - (state.playedMs || 0)))
    state.budgetTimer.unref?.()
  }

  async settled(scope) {
    const state = this.devices.get(scopeKey(scope))
    await state?.billingPending
  }

  async resumeBilling(state) {
    const result = await this._meter(state, { playedMs: state.playedMs || 0 })
    return !result?.terminal
  }

  async receiptAsync(input) {
    const result = this.receipt(input)
    const state = this.devices.get(scopeKey(input))?.streamId === input.streamId
      ? this.devices.get(scopeKey(input)) : this.retired.get(input.streamId)
    await state?.billingPending
    return result
  }

  async pausedReceipt(state, input) {
    if (!state?.suspended || state.streamId !== input.streamId || state.tenantId !== input.tenantId
      || state.deviceId !== input.deviceId || state.sessionId !== input.sessionId) return { status: 'stale' }
    await this._meter(state, { playedMs: input.playedMs, terminal: input.type === 'audio_finished', reason: input.reason })
    return { status: 'paused' }
  }

  async select(input) {
    const { tenantId, roomId, deviceId, pointId } = input
    if (![tenantId, roomId, deviceId, pointId].every(requiredId)) throw new TypeError('Invalid playback scope')
    input.signal?.throwIfAborted()
    const key = scopeKey(input)
    const previous = this.devices.get(key)
    const now = this.now()
    if (!input.force && previous?.pointId === pointId && previous.roomId === roomId && now - previous.selectedAt < this.dedupMs) {
      return { status: 'duplicate' }
    }
    if (!previous && this.devices.size >= this.maxDevices) throw new Error('PLAYBACK_CAPACITY')
    if (this.nativeInsert.get(input)) await this.stop(input)
    if (previous) this._retire(previous)
    previous?.controller.abort()
    previous?.externalCleanup?.()
    if (previous?.streamId) this._archive({ ...this.snapshot(previous), reason: 'superseded' })
    const controller = new AbortController()
    const abort = () => controller.abort()
    input.signal?.addEventListener('abort', abort, { once: true })
    const state = { tenantId, roomId, deviceId, pointId, transport: input.transport, sessionId: input.sessionId, selectedAt: now, generation: randomUUID(),
      source: input.source || 'point', controller, externalCleanup: () => input.signal?.removeEventListener('abort', abort), status: 'preparing', streamId: null }
    this.devices.set(key, state)
    if (state.source === 'stationary') this.lastStops.delete(key)
    const isCurrent = () => (this.devices.get(key) === state || state.suspended) && !controller.signal.aborted && (!input.isCurrent || input.isCurrent() !== false)
    const abandoned = () => {
      if (this.devices.get(key) === state && !['unknown', 'stopped'].includes(state.status)) {
        state.status = 'abandoned'
        this._emit({ type: 'playback', ...this.snapshot(state) })
      }
      return { status: 'abandoned' }
    }
    this._emit({ type: 'playback', ...this.snapshot(state) })
    try {
      await this.billing?.assertCanPlay?.({ tenantId })
      // The delivery format is a property of the room's transport, not of the
      // caller: one predicate decides it for every source.
      const pcm = this.pcmFor ? this.pcmFor(input) === true : undefined
      const audio = await this.prepareAudio({ ...input, pcm, signal: controller.signal, isCurrent })
      if (!isCurrent()) return abandoned()
      // A prepared segment is either a URL to fetch or PCM already assembled for
      // a robot that takes bytes. Both are valid; neither is inspected further.
      if (!audio || (typeof audio.url !== 'string' && !audio.pcm)) throw new Error('AUDIO_NOT_PREPARED')
      if (!audio.pcm) {
        const url = new URL(audio.url)
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('INVALID_AUDIO_URL')
      }
      // A stream is allocated only for a currently selected, prepared playback.
      state.streamId = `s_${randomUUID()}`
      state.status = 'dispatching'
      state.durationMs = Number.isFinite(audio.durationMs) ? audio.durationMs : undefined
      state.sentenceEndMs = Array.isArray(audio.sentenceEndMs) ? audio.sentenceEndMs.filter((ms, index, values) =>
        Number.isSafeInteger(ms) && ms > 0 && ms < state.durationMs && (index === 0 || ms > values[index - 1])) : []
      state.mediaAccess = audio.mediaAccess
      if (this.billing) {
        const category = state.source === 'barrage' ? 'barrage' : state.source === 'shortcut' ? 'mp3' : audio.route === 'mp3' ? 'mp3' : 'tts'
        const budget = await this.billing.begin({ tenantId, roomId, deviceId, streamId: state.streamId,
          category, durationMs: state.durationMs, transport: input.transport })
        state.billed = true
        state.allowedDurationMs = budget.allowedDurationMs
        if (budget.terminal) throw Object.assign(new Error('BILLING_INSUFFICIENT'), { code: 'BILLING_INSUFFICIENT' })
        if (!isCurrent()) {
          await this._meter(state, { terminal: true, playedMs: 0, reason: 'abandoned' })
          return abandoned()
        }
      }
      state.receiptDeadline = this.now() + receiptWindowMs(state.durationMs)
      await this.gateway.play({ tenantId, roomId, deviceId, signal: controller.signal, isCurrent,
        transport: input.transport, sessionId: input.sessionId, source: state.source, validateForPlayback: audio.validateForPlayback,
        message: { type: 'play_audio', stream_id: state.streamId, point_id: pointId,
          ...(audio.pcm
            ? { source: 'pcm', pcm: audio.pcm, codec: 'pcm16', sample_rate: 16000, channels: 1, bits: 16 }
            : { source: 'url', url: audio.url, codec: 'mp3', sample_rate: 16000, channels: 1, bits: 16 }),
          interrupt: true, ...(Number.isSafeInteger(state.allowedDurationMs) ? { max_played_ms: state.allowedDurationMs } : {}), ...(Number.isFinite(audio.durationMs) ? { duration_ms: audio.durationMs } : {}),
          ...(Array.isArray(audio.sentenceEndMs) && (isBrowser(deviceId)
            || this.gateway.supportsSentenceBoundaries?.({ tenantId, roomId, deviceId, sessionId: input.sessionId }))
            ? { sentence_end_ms: audio.sentenceEndMs.filter((ms, index, values) =>
              Number.isSafeInteger(ms) && ms > 0 && ms < state.durationMs && (index === 0 || ms > values[index - 1])) } : {}),
          ...(Number.isFinite(audio.expiresAt) ? { url_expires_at: audio.expiresAt } : {}) } })
      if (!isCurrent()) return abandoned()
      // A synchronous/fast device receipt may already have moved this state.
      if (state.status === 'dispatching') {
        state.status = 'dispatched'
        this._emit({ type: 'playback', ...this.snapshot(state) })
      }
      return this.snapshot(state)
    } catch (error) {
      if (state.billed && state.startedAt === undefined) await this._meter(state, { terminal: true, playedMs: 0, reason: 'dispatch-failed' })
      if (!isCurrent()) return abandoned()
      if (state.source === 'stationary') {
        state.failureStage = state.streamId ? 'dispatch' : error?.message === 'ROBOT_AUDIO_REWRITE_REJECTED' ? 'rewrite' : 'prepare_audio'
      }
      state.status = 'failed'
      if (error?.code === 'BILLING_INSUFFICIENT' || error?.message === 'BILLING_INSUFFICIENT') {
        state.billingError = 'BILLING_INSUFFICIENT'
      }
      const failure = { ...this.snapshot(state), error: state.billingError || 'PLAYBACK_FAILED' }
      this._emit({ type: 'playback', ...failure })
      return failure
    }
  }

  // Only the webpage player can preserve an MP3 element and its playhead.
  suspend(scope) {
    const key = scopeKey(scope), state = this.devices.get(key)
    if (!state?.streamId || !['playing', 'dispatched'].includes(state.status)) return null
    state.suspended = true
    state.suspendedAt = this.now()
    this.devices.delete(key)
    return state
  }

  restore(state) {
    const key = scopeKey(state), previous = this.devices.get(key)
    if (previous) this._retire(previous)
    previous?.controller.abort()
    previous?.externalCleanup?.()
    state.suspended = false
    state.receiptDeadline += this.now() - state.suspendedAt
    state.status = 'dispatched'
    this.devices.set(key, state)
  }

  receipt({ tenantId, deviceId, transport, sessionId, streamId, type, reason, replay = false, playedMs }) {
    if (![tenantId, deviceId, streamId].every(requiredId) || !['audio_started', 'audio_finished', 'audio_progress'].includes(type)) return { status: 'invalid' }
    if (type === 'audio_finished' && !['completed', 'stopped', 'failed'].includes(reason)) return { status: 'invalid' }
    let state = this.devices.get(scopeKey({ tenantId, deviceId }))
    if (state?.streamId !== streamId) {
      const retired = this.retired.get(streamId)
      if (retired && (playedMs === undefined || (Number.isSafeInteger(playedMs) && playedMs >= 0 && playedMs <= Math.min(86400000, (retired.durationMs ?? 86400000) + 1000))) && retired.tenantId === tenantId && retired.deviceId === deviceId
        && (transport === undefined || retired.transport === transport)
        && (sessionId === undefined || retired.sessionId === sessionId) && type === 'audio_finished') {
        this._meter(retired, { playedMs, terminal: true, reason })
      }
      this._archive({ tenantId, deviceId, streamId, type, reason: 'stale-receipt' })
      return { status: 'archived' }
    }
    if (playedMs !== undefined && (!Number.isSafeInteger(playedMs) || playedMs < 0
      || playedMs > Math.min(86400000, (state.durationMs ?? 86400000) + 1000))) return { status: 'invalid' }
    if (transport !== undefined && transport !== state?.transport) return { status: 'stale' }
    if (sessionId !== undefined && sessionId !== state?.sessionId) return { status: 'stale' }
    const receipt = { tenantId, deviceId, streamId, type, reason, replay, playedMs }
    if (replay && state?.streamId === streamId && state.status === 'unknown') {
      this._archive({ ...receipt, reason: 'replayed-receipt' })
      if (type === 'audio_finished') {
        this._meter(state, { playedMs, terminal: true, reason })
        state.status = reason
        if (reason === 'failed' && !isBrowser(deviceId)) state.receiptFailure = robotFailure(state, playedMs, 'ROBOT_PLAYBACK_FAILED')
        this._emit({ type: 'playback', ...this.snapshot(state) })
      }
      return this.snapshot(state)
    }
    if (!state || state.streamId !== streamId || state.controller.signal.aborted || ['completed', 'stopped', 'failed'].includes(state.status) || replay) {
      this._archive({ ...receipt, reason: replay ? 'replayed-receipt' : 'stale-receipt' })
      return { status: 'archived' }
    }
    if (type === 'audio_progress') {
      if (state.startedAt === undefined) return { status: 'invalid' }
      if (state.nativePaused) return this.snapshot(state)
      if (Number.isSafeInteger(playedMs) && playedMs >= (state.positionHintMs || 0)) {
        state.positionHintMs = playedMs
        state.positionHintAt = this.now()
      }
      this._meter(state, { playedMs })
      return this.snapshot(state)
    }
    if (type === 'audio_started' && state.startedAt === undefined) {
      state.startedAt = this.now()
      state.positionHintMs = playedMs ?? 0
      state.positionHintAt = state.startedAt
      state.receiptDeadline = state.startedAt + receiptWindowMs(state.durationMs)
      this._meter(state, { playedMs: playedMs ?? 0 })
      this._budget(state)
    }
    if (type === 'audio_finished') {
      const insertion = this.nativeInsert.snapshot(state)
      if (insertion) this._diagnostic('robot_main_terminal_during_insert', state, { reason, playedMs, insertion })
      clearTimeout(state.budgetTimer)
      if (reason !== 'completed') this.nativeInsert.abort(state)
      this._meter(state, { playedMs, terminal: true, reason })
    }
    if (!isBrowser(deviceId)) {
      const zeroPlayed = reason === 'completed' && playedMs === 0 && state.durationMs > 0
      if (type === 'audio_finished' && (zeroPlayed || reason === 'failed')) {
        state.receiptFailure = robotFailure(state, playedMs, zeroPlayed ? 'ROBOT_ZERO_PLAYED' : 'ROBOT_PLAYBACK_FAILED')
        state.status = 'failed'
        const failure = this.snapshot(state)
        this._archive({ ...failure, reason: failure.error })
        this._emit({ type: 'playback', ...failure })
        return failure
      }
    }
    state.status = type === 'audio_started' ? 'playing' : reason
    this._emit({ type: 'playback', ...this.snapshot(state) })
    if (type === 'audio_finished' && reason === 'completed') {
      // Mark terminal before invoking the callback so duplicate receipts cannot advance twice.
      const advance = () => {
        if (state.budgetExhausted || state.billingError) return
        const failed = error => {
          if (error?.code !== 'BILLING_INSUFFICIENT' && error?.message !== 'BILLING_INSUFFICIENT') return
          if (this.devices.get(scopeKey(state)) !== state) return
          state.billingError = 'BILLING_INSUFFICIENT'
          state.status = 'stopped'
          this._emit({ type: 'playback', ...this.snapshot(state) })
        }
        try { Promise.resolve(this.onAdvance(this.snapshot(state))).catch(failed) } catch (error) { failed(error) }
      }
      const afterInsertion = () => { if (!this.nativeInsert.holdAdvance(state, advance)) advance() }
      if (this.billing) state.billingPending.then(afterInsertion, () => {})
      else afterInsertion()
    }
    return this.snapshot(state)
  }

  // Connection loss cancels unfinished preparation but does not command the
  // robot to stop downloaded audio. A replay may settle an unknown old stream,
  // but never advances a continuous program or resumes playback.
  disconnect(scope) {
    const state = this.devices.get(scopeKey(scope))
    this.nativeInsert.abort(scope)
    if (!state || ['completed', 'stopped', 'failed', 'abandoned'].includes(state.status)) return
    clearTimeout(state.budgetTimer)
    state.controller.abort()
    state.externalCleanup?.()
    state.status = state.streamId ? 'unknown' : 'abandoned'
    this._emit({ type: 'playback', ...this.snapshot(state) })
  }

  expire() {
    for (const state of this.devices.values()) {
      if (!state.nativePaused && ['dispatching', 'dispatched', 'playing'].includes(state.status) && this.now() > state.receiptDeadline) this.disconnect(state)
    }
  }

  async stop({ tenantId, deviceId }, { sendStop = true, error, detail } = {}) {
    const key = scopeKey({ tenantId, deviceId })
    const state = this.devices.get(key)
    if (!state) return { status: 'idle' }
    this.nativeInsert.abort(state)
    clearTimeout(state.budgetTimer)
    state.controller.abort()
    state.externalCleanup?.()
    state.status = 'stopped'
    const stopped = { ...this.snapshot(state), ...(error && { error, detail }) }
    this._retire(state)
    this._archive({ ...this.snapshot(state), reason: 'operator-stop' })
    this.devices.delete(key)
    // stop is scoped to the old stream; it must not stop a subsequent selection.
    if (sendStop && state.streamId && this.gateway.stop) await this.gateway.stop({ tenantId, deviceId, transport: state.transport, sessionId: state.sessionId,
      message: { type: 'stop_audio', stream_id: state.streamId, reason: 'user_cancel' } })
    if (!this.devices.has(key)) this._emit({ type: 'playback', ...stopped })
    return stopped
  }

  snapshot(stateOrScope) {
    const state = stateOrScope?.controller ? stateOrScope : this.devices.get(scopeKey(stateOrScope || {}))
    if (!state) return { status: 'idle' }
    const { tenantId, roomId, deviceId, pointId, generation, status, streamId, source } = state
    return { tenantId, roomId, deviceId, pointId, generation, status, streamId, source,
      ...(Number.isSafeInteger(state.playedMs) && { playedMs: state.playedMs }),
      ...(state.billingError && { error: state.billingError, detail: state.billingError === 'BILLING_INSUFFICIENT' ? '余额不足或尚未充值，请充值后开启播报。' : '播放计费暂时无法确认，请稍后重试。' }),
      ...(Number.isFinite(state.durationMs) && { durationMs: state.durationMs }),
      ...(status === 'failed' && state.failureStage && { failureStage: state.failureStage }),
      ...(status === 'failed' && state.failureStage === 'rewrite' && {
        detail: '本轮改写未生成可播讲解，定点播报已停止。可补充讲解资料后重新开启。' }),
      ...(status === 'failed' && state.receiptFailure) }
  }
}
