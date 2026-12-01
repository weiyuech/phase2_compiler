import { BARRAGE_WINDOW_CAPACITY } from './barrage-reply-window.js'

// Arrival, preparation and playback receipts are the only wakeups. There is no
// zero-minute window or polling timer. At most one reply is synthesizing and
// two replies are outstanding (playing, ready, or synthesizing).
export class BarrageReplyImmediate {
  constructor({ rules, knowledge, signal, now, rank, deliver, skip, ttlMs = 120000 }) {
    Object.assign(this, { rules, knowledge, signal, now, rank, deliver, skip, ttlMs })
    this.pending = []
    this.selected = []
    this.ranking = []
    this.locked = new Map()
    this.cooldowns = new Map()
    this.inFlight = new Set()
    this.cache = new Map()
    signal.addEventListener('abort', () => {
      this.pending = []
      this.selected = []
      this.ranking = []
      this.locked.clear()
      this.cooldowns.clear()
      this.inFlight.clear()
      this.cache.clear()
      this.knowledge = ''
      this.preparing = null
    }, { once: true })
  }
  release(event) {
    if (this.locked.get(event.text) === event) this.locked.delete(event.text)
  }
  discard(event, reason) {
    this.release(event)
    this.skip(event, reason)
  }
  prune() {
    const now = this.now()
    for (const [text, until] of this.cooldowns) if (until <= now) this.cooldowns.delete(text)
    for (const key of ['pending', 'selected', 'ranking']) {
      this[key] = this[key].filter(event => {
        if (event.receivedAt + this.ttlMs > now) return true
        this.discard(event, 'expired-window')
        return false
      })
    }
  }
  add(event) {
    if (this.signal.aborted) return { status: 'stale-source' }
    this.prune()
    const filters = [[this.rules.honorAbove, event.honorLevel], [this.rules.fanAbove, event.fanLevel]]
    let reason
    if (filters.some(([threshold, level]) => threshold != null && level == null)) reason = 'missing-level'
    else if (filters.some(([threshold, level]) => threshold != null && level <= threshold)) reason = 'level'
    else if (this.locked.has(event.text) || this.cooldowns.has(event.text)) reason = 'duplicate-text'
    else if (this.locked.size - this.inFlight.size >= BARRAGE_WINDOW_CAPACITY) reason = 'capacity'
    if (reason) { this.skip(event, reason); return { status: reason } }
    this.locked.set(event.text, event)
    this.pending.push(event)
    this.wake()
    return { status: 'collected' }
  }
  wake() {
    if (this.signal.aborted || this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      if (!this.processing && !this.signal.aborted) void this.drain()
    })
  }
  async drain() {
    this.processing = true
    try {
      while (!this.signal.aborted && !this.preparing && this.inFlight.size < 2) {
        this.prune()
        if (!this.selected.length) {
          if (!this.pending.length) return
          const events = this.pending
          this.pending = []
          this.ranking = events
          const excluded = new Map()
          let indices
          try {
            indices = await this.rank(events.map(event => event.text), this.knowledge, this.rules.limit, {
              exactDuplicates: true, cache: this.cache, signal: this.signal,
              onExcluded: (index, reason) => excluded.set(index, reason),
            })
          } catch {
            if (!this.signal.aborted) this.ranking.forEach(event => this.discard(event, 'rank-failed'))
            this.ranking = []
            continue
          }
          if (this.signal.aborted) return
          this.prune()
          const live = new Set(this.ranking)
          const selected = new Set(indices.filter(index => Number.isInteger(index) && index >= 0 && index < events.length).slice(0, this.rules.limit))
          events.forEach((event, index) => {
            if (live.has(event) && !selected.has(index)) this.discard(event, excluded.get(index) || 'unselected')
          })
          this.selected = [...selected].map(index => events[index]).filter(event => live.has(event))
          this.ranking = []
          if (!this.selected.length) continue
        }
        const event = this.selected.shift()
        this.inFlight.add(event)
        this.preparing = event
        const onPrepared = () => {
          if (this.signal.aborted || this.preparing !== event) return
          this.preparing = null
          this.wake()
        }
        let receipt
        try { receipt = this.deliver(event, onPrepared) }
        catch { receipt = Promise.resolve({ status: 'failed' }) }
        Promise.resolve(receipt).then(result => this.settle(event, result), () => this.settle(event, { status: 'failed' }))
      }
    } finally { this.processing = false }
  }
  settle(event, result) {
    if (this.signal.aborted) return
    this.inFlight.delete(event)
    if (this.preparing === event) this.preparing = null
    this.release(event)
    if (['played', 'completed'].includes(result?.status)) {
      this.cooldowns.set(event.text, this.now() + 60000)
      while (this.cooldowns.size > BARRAGE_WINDOW_CAPACITY) this.cooldowns.delete(this.cooldowns.keys().next().value)
    }
    this.wake()
  }
}
