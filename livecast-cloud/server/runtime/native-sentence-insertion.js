import { randomUUID } from 'node:crypto'

const key = scope => JSON.stringify([scope.tenantId, scope.deviceId])
const terminalTypes = new Set(['insert_finished', 'insert_failed', 'insert_skipped'])
// The board downloads and decodes the inserted MP3 before the boundary arrives.
// A cue 2.7s ahead failed with "preload failed" after ~5s (2026-11-16), so only
// offer boundaries that leave room to preload; otherwise wait for the next one.
const DEFAULT_MIN_LEAD_MS = 0

// The board owns the actual boundary and local resume. Elapsed time here is
// only a scheduling hint; only authenticated board positions enter billing.
export class NativeSentenceInsertion {
  constructor(owner, { enabled = false, cancelTimeoutMs = 3000, cancelAttempts = 2, minLeadMs = DEFAULT_MIN_LEAD_MS,
    defaultLeadMs = 0 } = {}) {
    this.owner = owner
    this.enabled = enabled === true
    this.cancelTimeoutMs = cancelTimeoutMs
    // The board does not always answer stop_insert. Retrying a couple of times
    // before declaring the round lost keeps a single silent packet from ending
    // a broadcast that is otherwise healthy.
    this.cancelAttempts = Number.isSafeInteger(cancelAttempts) && cancelAttempts >= 0 ? cancelAttempts : 2
    this.minLeadMs = Number.isSafeInteger(minLeadMs) && minLeadMs >= 0 ? minLeadMs : DEFAULT_MIN_LEAD_MS
    // Preload time is measured, never assumed: it differs per clip and per board
    // load. An EWMA of send -> insert_ready, raised by any observed preload
    // failure, replaces a fixed constant.
    this.readyLeadMs = null
    // Until the board reports its first preload time, wait this long before a
    // boundary. Measured 2026-11-17: send -> board processing took ~2.4s, so a
    // nearer boundary was already gone and the board answered insert_skipped.
    this.defaultLeadMs = Number.isSafeInteger(defaultLeadMs) && defaultLeadMs >= 0 ? defaultLeadMs : 0
    this.maxLeadMs = 15000
    this.skipLeadCapMs = 5000
    this.active = new Map()
    this.retired = new Map()
  }

  get(scope) { return this.active.get(key(scope)) }
  leadMs() { return Math.max(this.minLeadMs, this.readyLeadMs ?? this.defaultLeadMs) }
  // A board that advertises sentence boundaries picks the boundary itself, so no
  // future cue is required for an insertion to be possible.
  freeChoice(input) { return this.owner.gateway.supportsSentenceBoundaries?.(input) === true }
  canInsert(input) { return this.cue(input) !== null || this.freeChoice(input) }
  observeLead(ms) {
    if (!Number.isFinite(ms) || ms < 0) return
    // First sample is taken as-is; later ones are smoothed so one slow preload
    // does not stall the next reply.
    const next = this.readyLeadMs === null ? ms : this.readyLeadMs * 0.5 + ms * 0.5
    this.readyLeadMs = Math.min(this.maxLeadMs, Math.round(next))
  }
  cue(input) {
    const main = this.owner.devices.get(key(input))
    if (!this.enabled || this.get(input) || !this.owner.gateway.supportsSentenceInsert?.(input)
      || !main || main.transport !== 'native' || main.source !== 'stationary' || main.status !== 'playing'
      || main.roomId !== input.roomId || main.sessionId !== input.sessionId || main.controller.signal.aborted) return null
    const position = (main.positionHintMs || 0) + Math.max(0, this.owner.now() - (main.positionHintAt ?? main.startedAt))
    return main.sentenceEndMs?.find(ms => ms > position + this.leadMs() && ms < main.durationMs) ?? null
  }

  snapshot(scope) {
    const state = this.get(scope)
    return state ? { streamId: state.streamId, mainStreamId: state.main.streamId, status: state.status,
      sentenceEndMs: state.sentenceEndMs, ...(state.actualEndMs !== undefined && { actualEndMs: state.actualEndMs }),
      ...(state.cancelReason && { cancelReason: state.cancelReason }) } : null
  }

  emit(state, extra = {}) {
    this.owner._emit({ type: 'playback', nativeInsertion: true, tenantId: state.tenantId, roomId: state.roomId,
      deviceId: state.deviceId, source: 'barrage', streamId: state.streamId, mainStreamId: state.main.streamId,
      status: state.status === 'skipped' ? 'stopped' : state.status, insertionStatus: state.status,
      ...(Number.isFinite(state.durationMs) && { durationMs: state.durationMs }), ...extra })
  }

  async insert(input) {
    const sentenceEndMs = this.cue(input)
    if (sentenceEndMs === null && !this.freeChoice(input)) return { status: 'unavailable' }
    const main = this.owner.devices.get(key(input)), controller = new AbortController()
    const state = { tenantId: main.tenantId, roomId: main.roomId, deviceId: main.deviceId,
      sessionId: main.sessionId, transport: 'native', source: 'barrage', main, controller, input,
      retries: input.retries === 1, streamId: `ins_${randomUUID()}`, sentenceEndMs, status: 'preparing' }
    this.active.set(key(input), state)
    const isCurrent = () => this.get(input) === state && this.owner.devices.get(key(input)) === main
      && main.status === 'playing' && !main.controller.signal.aborted && !controller.signal.aborted
      && (!input.isCurrent || input.isCurrent())
    const abort = () => { void this.cancel(state).catch(() => {}) }
    input.signal?.addEventListener('abort', abort, { once: true })
    state.externalCleanup = () => input.signal?.removeEventListener('abort', abort)
    state.stopForBilling = () => this.failClosed(state, 'BILLING_INSUFFICIENT')
    try {
      if (input.signal?.aborted) throw new Error('INSERT_CANCELLED')
      const audio = await this.owner.prepareAudio({ ...input, signal: controller.signal, isCurrent })
      if (!isCurrent()) throw new Error('INSERT_CANCELLED')
      const url = new URL(audio.url)
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('INVALID_AUDIO_URL')
      state.durationMs = audio.durationMs
      if (this.owner.billing) {
        const budget = await this.owner.billing.begin({ ...input, streamId: state.streamId,
          category: 'barrage', durationMs: state.durationMs })
        state.billed = true
        state.allowedDurationMs = budget.allowedDurationMs
        if (budget.terminal) throw new Error('BILLING_INSUFFICIENT')
      }
      if (!isCurrent()) throw new Error('INSERT_CANCELLED')
      // Publication/billing may take time. Do not send a cue already behind us.
      const position = (main.positionHintMs || 0) + Math.max(0, this.owner.now() - (main.positionHintAt ?? main.startedAt))
      // The server's boundary is measured from the real audio (silence-snapped) and
      // the board reproduces it within ~20ms, so it stays the default even when the
      // board could choose. Only when this stream has no usable boundary left does
      // the choice move to the board.
      state.sentenceEndMs = main.sentenceEndMs.find(ms => ms > position + this.leadMs() && ms < main.durationMs) ?? null
      if (state.sentenceEndMs === null && !this.freeChoice(input)) throw new Error('INSERT_BOUNDARY_PASSED')
      state.status = 'dispatching'
      state.dispatchAttempted = true
      const sent = await this.owner.gateway.insert({ ...input, signal: controller.signal, isCurrent,
        validateForPlayback: audio.validateForPlayback,
        // The board opens inserted audio through the same path as play_audio, so the
        // request must carry the same transport fields. Sending only url + sentence_end_ms
        // was rejected by the board in ~1.5s with error_code -5 (2026-11-16), before any
        // download happened: without `source` it cannot tell URL pull from WS push.
        // Match the vendor sample exactly: five fields, no extras. Anything else
        // risks a strict parser rejecting the message before it fetches the clip.
        message: { type: 'insert_audio', stream_id: state.streamId, url: audio.url,
          ...(state.sentenceEndMs === null ? {} : { sentence_end_ms: state.sentenceEndMs }), interrupt: true } })
      if (sent === false) throw Object.assign(new Error('ROBOT_INSERT_NOT_SENT'), { code: 'ROBOT_INSERT_NOT_SENT' })
      state.sent = true
      state.sentAt = this.owner.now()
      state.sentPositionMs = position
      if (this.get(state) !== state) return { status: state.status, streamId: state.streamId }
      if (state.status === 'dispatching') state.status = 'dispatched'
      if (state.status === 'cancelling') await this.sendCancel(state)
      this.armDeadline(state, Math.max(0, (state.sentenceEndMs ?? position) - position)
        + (state.durationMs || 5000) + 30000)
      this.emit(state)
      return { status: state.status, streamId: state.streamId, nativeInsertion: true,
        durationMs: state.durationMs, startWaitMs: Math.max(0, state.sentenceEndMs - position) }
    } catch (error) {
      // A transport exception might follow a write. Stop the entire old stream
      // when delivery is ambiguous; never retry this insertion ID.
      if (state.dispatchAttempted && error.code !== 'ROBOT_INSERT_NOT_SENT' && !state.terminalReceipt) {
        await this.failClosed(state, 'ROBOT_INSERT_DISPATCH_UNCONFIRMED')
        return { status: 'failed', error: 'ROBOT_INSERT_DISPATCH_UNCONFIRMED' }
      }
      state.terminalReceipt = true
      if (this.get(state) === state) this.finish(state, 'skipped')
      if (state.billed) await this.owner._meter(state, { terminal: true, playedMs: 0, reason: 'abandoned' })
      if (error.message === 'BILLING_INSUFFICIENT' || error.code === 'BILLING_INSUFFICIENT') await this.failClosed(state, 'BILLING_INSUFFICIENT')
      return { status: 'skipped', error: error.message === 'INSERT_BOUNDARY_PASSED' ? 'ROBOT_INSERT_BOUNDARY_PASSED' : 'ROBOT_INSERT_NOT_DISPATCHED' }
    }
  }

  armDeadline(state, ms) {
    clearTimeout(state.receiptTimer)
    state.receiptTimer = setTimeout(() => {
      if (this.get(state) !== state) return
      this.owner._diagnostic('robot_insert_receipt_timeout', state, { mainStreamId: state.main.streamId,
        insertionStatus: state.status, sentenceEndMs: state.sentenceEndMs })
      // Missing B receipts do not prove A has stopped. Ask the board to end B
      // first; its terminal receipt preserves the same main stream and resume.
      // The existing cancellation deadline still bounds an unconfirmed stop.
      void this.cancel(state, 'ROBOT_INSERT_RECEIPT_TIMEOUT').catch(() => {})
    }, ms)
    state.receiptTimer.unref?.()
  }

  async receipt(input) {
    const active = this.get(input)
    const state = active?.streamId === input.streamId ? active : this.retired.get(input.streamId)
    if (!state || state.streamId !== input.streamId || state.tenantId !== input.tenantId || state.roomId !== input.roomId
      || state.deviceId !== input.deviceId || state.sessionId !== input.sessionId || input.replay
      || (input.transport !== undefined && input.transport !== 'native')) return { status: 'stale' }
    if (state.terminalReceipt || (!terminalTypes.has(input.type) && !['insert_ready', 'insert_started'].includes(input.type))) return { status: 'stale' }
    // An abandoned insertion can still start on the board when stop_insert was
    // never acknowledged. Its late start and finish must still resume the
    // narration, but a late "ready" must not revive it.
    if (state.abandoned && input.type === 'insert_ready') return { status: 'stale' }
    const main = state.main
    if (input.type === 'insert_ready') {
      if (input.ready !== true || state.startedAt !== undefined || state.status === 'cancelling' || state.aborted) return { status: state.status }
      if (state.sentAt !== undefined) this.observeLead(this.owner.now() - state.sentAt)
      state.status = 'ready'
    } else if (input.type === 'insert_started') {
      if (state.startedAt !== undefined || state.aborted) return { status: state.status }
      if (!Number.isSafeInteger(input.actualEndMs) || input.actualEndMs < 0 || input.actualEndMs > main.durationMs) return { status: 'invalid' }
      state.startedAt = this.owner.now()
      state.actualEndMs = input.actualEndMs
      if (main.status === 'playing' && !main.controller.signal.aborted) {
        main.nativePaused = true
        main.positionHintMs = input.actualEndMs
        main.positionHintAt = state.startedAt
        clearTimeout(main.budgetTimer)
        main.budgetTimer = null
        await this.owner._meter(main, { playedMs: input.actualEndMs })
      }
      if (state.status !== 'cancelling') state.status = 'playing'
      await this.owner._meter(state, { playedMs: 0 })
      if (state.aborted) return { status: state.status }
      if (Number.isSafeInteger(state.allowedDurationMs) && state.allowedDurationMs < state.durationMs) {
        state.budgetTimer = setTimeout(() => { void this.failClosed(state, 'BILLING_INSUFFICIENT').catch(() => {}) }, state.allowedDurationMs)
        state.budgetTimer.unref?.()
      }
      this.armDeadline(state, (state.durationMs || 5000) + 30000)
    } else {
      if (input.type === 'insert_finished' && (!['completed', 'stopped', 'failed'].includes(input.reason)
        || !Number.isSafeInteger(input.playedMs) || input.playedMs < 0 || input.playedMs > (state.durationMs || 86400000) + 1000)) return { status: 'invalid' }
      state.terminalReceipt = true
      // A skip with the board's own position proves the cue had already passed:
      // the next attempt must look further ahead.
      if (input.type === 'insert_skipped' && Number.isSafeInteger(input.currentMs)
        && Number.isFinite(state.sentenceEndMs) && input.currentMs > state.sentenceEndMs) {
        // Capped lower than a preload measurement: one odd skip (board busy, clock
        // hiccup) must not push every later reply a whole sentence away.
        this.readyLeadMs = Math.min(this.skipLeadCapMs, Math.max(this.readyLeadMs ?? 0,
          input.currentMs - state.sentenceEndMs + 800))
      }
      // A preload failure means the lead we gave was too short. Learn from it so
      // the next clip waits for a boundary the board can actually make.
      if (input.type === 'insert_failed' && Number.isFinite(state.sentPositionMs) && Number.isFinite(state.sentenceEndMs)) {
        this.readyLeadMs = Math.min(this.maxLeadMs, Math.max(this.readyLeadMs ?? 0,
          Math.round((state.sentenceEndMs - state.sentPositionMs) * 1.5)))
      }
      const reason = input.type === 'insert_finished' ? input.reason : 'skipped'
      // The board's preload time varies per clip. When it reports a failed preload
      // the boundary has passed, so re-cue the same reply at the next sentence
      // instead of giving up. Bounded to one retry per reply.
      const retry = input.type === 'insert_failed' && !state.aborted && !state.abandoned && !state.retries
        && main.status === 'playing' && !main.controller.signal.aborted && state.input
      // Mark terminal before awaiting accounting so duplicate receipts are inert.
      this.finish(state, reason, false)
      if (retry) {
        const timer = setTimeout(() => { void this.insert({ ...state.input, retries: 1 }).catch(() => {}) }, 0)
        timer.unref?.()
      }
      await this.owner._meter(state, { terminal: true, playedMs: input.type === 'insert_finished' ? input.playedMs : 0, reason })
      if (!state.aborted && this.owner.devices.get(key(main)) === main && !main.controller.signal.aborted) {
        if (main.nativePaused) {
          main.nativePaused = false
          main.receiptDeadline += this.owner.now() - state.startedAt
          main.positionHintAt = this.owner.now()
          if (main.status === 'playing') this.owner._budget(main)
        }
        const advance = main.nativeAdvance
        delete main.nativeAdvance
        if (advance) advance()
      }
    }
    this.emit(state)
    return { status: state.status, streamId: state.streamId }
  }

  finish(state, status, emit = true) {
    clearTimeout(state.receiptTimer)
    clearTimeout(state.cancelTimer)
    clearTimeout(state.budgetTimer)
    state.externalCleanup?.()
    if (this.get(state) === state) this.active.delete(key(state))
    state.status = status
    this.retired.set(state.streamId, state)
    if (this.retired.size > this.owner.maxArchive) this.retired.delete(this.retired.keys().next().value)
    if (emit) this.emit(state)
  }

  async cancel(scope, reason) {
    const state = this.get(scope)
    if (!state || state.status === 'cancelling') return this.snapshot(scope)
    clearTimeout(state.receiptTimer)
    if (reason) state.cancelReason = reason
    state.controller.abort()
    // Until the board reports insert_started the narration is still running on the
    // device: nothing is paused, so there is nothing to confirm and nothing to
    // resume. Retire the insertion and leave the round untouched. Asking the board
    // to drop it stays best effort because firmware may never answer stop_insert —
    // treating that silence as a lost round turned every cancelled reply into a
    // dead broadcast (2026-11-16 09:08).
    if (state.startedAt === undefined) {
      state.abandoned = true
      const sent = state.sent === true
      this.finish(state, 'stopped')
      if (sent) void this.sendCancel(state).catch(() => {})
      return { status: 'stopped' }
    }
    state.status = 'cancelling'
    this.emit(state)
    if (state.sent) void this.sendCancel(state).catch(() => {})
    state.cancelTimer = setTimeout(() => { void this.awaitCancel(state, 0).catch(() => {}) }, this.cancelTimeoutMs)
    state.cancelTimer.unref?.()
    return this.snapshot(scope)
  }

  // The board confirmed it paused the narration, so an unanswered stop really can
  // strand the round. Retry before escalating, then fail closed once.
  async awaitCancel(state, attempt) {
    if (state.terminalReceipt || state.aborted) return
    if (attempt < this.cancelAttempts) {
      if (state.sent) void this.sendCancel(state).catch(() => {})
      state.cancelTimer = setTimeout(() => { void this.awaitCancel(state, attempt + 1).catch(() => {}) }, this.cancelTimeoutMs)
      state.cancelTimer.unref?.()
      return
    }
    await this.failClosed(state, 'ROBOT_INSERT_CANCEL_UNCONFIRMED')
  }

  async sendCancel(state) {
    try { await this.owner.gateway.stopInsert({ ...state, message: { type: 'stop_insert', stream_id: state.streamId } }) }
    catch (error) {
      // A missing stop acknowledgement is reported, not fatal: the retry loop
      // decides whether the round is really lost.
      this.owner._diagnostic('robot_insert_stop_unconfirmed', state, { error: error?.message || 'STOP_INSERT_FAILED' })
    }
  }

  // Called before replacing/stopping/disconnecting A. Late B receipts may
  // settle its own meter, but can never restore or advance A.
  abort(scope) {
    const state = this.get(scope)
    if (!state) return
    state.aborted = true
    state.controller.abort()
    delete state.main.nativeAdvance
    this.finish(state, 'stopped')
  }

  holdAdvance(main, advance) {
    const state = this.get(main)
    if (!state) return false
    let timer, released = false
    const release = () => {
      if (released) return
      released = true
      clearTimeout(timer)
      if (main.nativeAdvance === release) delete main.nativeAdvance
      if (!main.controller.signal.aborted) advance()
    }
    main.nativeAdvance = release
    // The stream just ended, so every boundary we were waiting for is gone. A clip
    // the board never started can no longer play here: drop it and free the slot at
    // once, so a prepared barrage clip can take it as its own stream and the next
    // round follows. Nothing is paused on the device, so nothing has to be resumed.
    if (state.startedAt === undefined) {
      state.abandoned = true
      this.finish(state, 'stopped')
      release()
      return true
    }
    // The board is already playing the clip inside the stream. Waiting for its
    // terminal receipt is playback, not an idle gap; bound it in case the receipt
    // never comes.
    timer = setTimeout(() => { void this.cancel(main).then(release).catch(() => {}) },
      Math.min((state.durationMs || 5000) + 5000, 10000))
    timer.unref?.()
    return true
  }

  async failClosed(state, error) {
    // A terminal receipt already settled this insertion: the board is done with it.
    // Stopping the unrelated narration on the later cancel deadline is a false alarm
    // that turned the stationary broadcast off after a normal insert_finished.
    if (state.terminalReceipt) return
    if (state.failedClosed || this.owner.devices.get(key(state)) !== state.main || state.main.controller.signal.aborted) return
    // Only a board that reported insert_started has actually paused the narration.
    // Before that the main stream is still playing, so an unconfirmed insertion is
    // a scheduling miss, not a stalled broadcast: drop it and keep talking.
    if (state.startedAt === undefined && !String(error).startsWith('BILLING_')) {
      state.abandoned = true
      if (this.get(state) === state) this.finish(state, 'stopped')
      this.owner._diagnostic('robot_insert_abandoned', state, { error })
      return
    }
    state.failedClosed = true
    state.aborted = true
    this.owner._diagnostic('robot_insert_main_stop', state, { mainStreamId: state.main.streamId,
      insertionStatus: state.status, error, cancelReason: state.cancelReason })
    await this.owner.stop(state, { error,
      detail: error.startsWith('BILLING_') ? '余额不足或计费无法确认，播报已停止。' : '机器人插播未确认结束，已停止本轮讲解。请检查设备连接后重新开启。' })
  }
}
