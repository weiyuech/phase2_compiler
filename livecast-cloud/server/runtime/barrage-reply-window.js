export const BARRAGE_WINDOW_CAPACITY = 2000

// One open window and at most one waiting batch per listening session.
export class BarrageReplyWindow {
  constructor({ rules, knowledge, signal, now, rank, deliver, skip, schedule = setTimeout, cancel = clearTimeout }) {
    Object.assign(this, { rules, knowledge, signal, now, rank, deliver, skip, schedule, cancel })
    this.interval = rules.intervalMinutes * 60000
    this.boundary = now() + this.interval
    this.events = []
    this.cache = new Map()
    this.arm()
    signal.addEventListener('abort', () => {
      this.cancel(this.timer)
      this.events = []
      this.pending = null
      this.cache.clear()
      this.knowledge = ''
    }, { once: true })
  }
  arm() {
    this.timer = this.schedule(() => { this.rotate(); this.arm() }, Math.max(1, this.boundary - this.now()))
    this.timer?.unref?.()
  }
  add(event) {
    this.rotate()
    const filters = [[this.rules.honorAbove, event.honorLevel], [this.rules.fanAbove, event.fanLevel]]
    let reason
    if (filters.some(([threshold, level]) => threshold != null && level == null)) reason = 'missing-level'
    else if (filters.some(([threshold, level]) => threshold != null && level <= threshold)) reason = 'level'
    else if (this.events.length >= BARRAGE_WINDOW_CAPACITY) reason = 'capacity'
    if (reason) { this.skip(event, reason); return { status: reason } }
    this.events.push(event)
    return { status: 'collected' }
  }
  rotate() {
    const now = this.now()
    if (now < this.boundary || this.signal.aborted) return
    const events = this.events
    this.events = []
    const expires = this.boundary + this.interval
    this.boundary += (1 + Math.floor((now - this.boundary) / this.interval)) * this.interval
    if (this.pending) for (const event of this.pending.events) this.skip(event, 'expired-window')
    this.pending = null
    if (!events.length) return
    if (now >= expires) { for (const event of events) this.skip(event, 'expired-window'); return }
    this.pending = { events, expires }
    if (!this.processing) void this.drain()
  }
  async drain() {
    this.processing = true
    try {
      while (this.pending && !this.signal.aborted) {
        const { events, expires } = this.pending
        this.pending = null
        let selected
        const excluded = new Map()
        try {
          const indices = await this.rank(events.map(event => event.text), this.knowledge, this.rules.limit, {
            cache: this.cache, signal: this.signal, onExcluded: (index, reason) => excluded.set(index, reason),
          })
          selected = new Set(indices.slice(0, this.rules.limit))
        } catch {
          if (!this.signal.aborted) events.forEach((event, i) => this.skip(event, excluded.get(i) || 'rank-failed'))
          continue
        }
        if (this.signal.aborted) return
        events.forEach((event, i) => { if (!selected.has(i)) this.skip(event, excluded.get(i) || 'unselected') })
        const receipts = []
        for (const index of selected) {
          if (this.signal.aborted) return
          if (this.now() >= expires) { this.skip(events[index], 'expired-window'); continue }
          // Hold only the synthesis slot. A ready reply can wait for the
          // speaker while the next selected question is being synthesized.
          let prepared
          const ready = new Promise(resolve => { prepared = resolve })
          const receipt = this.deliver(events[index], prepared)
          receipts.push(receipt)
          await Promise.race([ready, receipt])
        }
        await Promise.all(receipts)
      }
    } finally { this.processing = false }
  }
}

// Dispatch can finish before the speaker does. Subscribe before sending so a
// fast receipt is observed as well, and only wait for the matching stream.
export async function playBarrageReply(runtime, input) {
  const terminal = new Set(['completed', 'stopped', 'failed', 'abandoned', 'unknown'])
  const early = new Map()
  const earlyStarts = new Map()
  let streamId, finish, timeout, startedAt, windowMs
  const receipt = new Promise(resolve => { finish = resolve })
  const arm = from => {
    clearTimeout(timeout)
    timeout = setTimeout(() => finish({ status: 'unknown' }), Math.max(0, from + windowMs - Date.now()))
    timeout.unref?.()
  }
  const unsubscribe = runtime.subscribe?.(event => {
    if (event.type !== 'playback' || event.source !== 'barrage' || event.roomId !== input.roomId ||
        event.tenantId !== input.tenantId || !event.streamId) return
    if (event.status === 'playing') {
      if (streamId === event.streamId && startedAt === undefined) {
        startedAt = Date.now()
        arm(startedAt)
      } else if (!streamId && !earlyStarts.has(event.streamId)) earlyStarts.set(event.streamId, Date.now())
    } else if (terminal.has(event.status)) {
      if (streamId === event.streamId) finish(event)
      else if (!streamId) early.set(event.streamId, event)
    }
  })
  const abort = () => finish({ status: 'abandoned' })
  input.signal.addEventListener('abort', abort, { once: true })
  try {
    input.signal.throwIfAborted()
    const result = await runtime.play(input)
    if (!result?.streamId || terminal.has(result.status) || !unsubscribe) return result
    streamId = result.streamId
    if (early.has(streamId)) return early.get(streamId)
    windowMs = (Number.isFinite(result.durationMs) && result.durationMs > 0 ? result.durationMs : 60000) + 35000
    startedAt = earlyStarts.get(streamId) ?? (result.status === 'playing' ? Date.now() : undefined)
    const startWaitMs = Number.isSafeInteger(result.startWaitMs) && result.startWaitMs >= 0
      ? Math.min(result.startWaitMs, 86400000) : 0
    arm(startedAt ?? (Date.now() + startWaitMs))
    return await receipt
  } finally {
    clearTimeout(timeout)
    unsubscribe?.()
    input.signal.removeEventListener('abort', abort)
  }
}
