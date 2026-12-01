import { createHash, randomUUID } from 'node:crypto'
import { BarrageReplyWindow } from './barrage-reply-window.js'
import { BarrageReplyImmediate } from './barrage-reply-immediate.js'

const keyOf = ({ tenantId, roomId }) => JSON.stringify([tenantId, roomId])
function id(value, name) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new TypeError(`${name} must preserve uint64 as a string`)
  if (typeof value === 'bigint') value = value.toString()
  if (typeof value === 'number') value = String(value)
  if (typeof value !== 'string' || !value.trim() || value.length > 160) throw new TypeError(`Invalid ${name}`)
  return value
}

/** Scope is trusted server context; payload-supplied tenant/room/session fields are ignored. */
export function normalizeBarrage(scope, raw, now = Date.now()) {
  const tenantId = id(scope.tenantId, 'tenantId'), roomId = id(scope.roomId, 'roomId')
  const sessionId = id(scope.sessionId, 'sessionId')
  const rawText = String(raw.text ?? '')
  const text = (scope.immediate ? rawText : rawText.replace(/\s+/g, ' ')).trim().slice(0, 2000)
  if (!text) throw new TypeError('Empty barrage text')
  const nickname = String(raw.nickname ?? '').trim().slice(0, 100)
  const userId = raw.userId == null ? null : id(raw.userId, 'userId')
  const source = ['dom', 'websocket', 'test'].includes(raw.source) ? raw.source : 'dom'
  const eventId = raw.eventId == null
    ? `derived:${createHash('sha256').update(JSON.stringify([source, userId, nickname, text, raw.occurredAt ?? now])).digest('hex')}`
    : id(raw.eventId, 'eventId')
  const levels = {}
  for (const key of ['honorLevel','fanLevel']) {
    if (Number.isInteger(raw[key]) && raw[key] >= 0 && raw[key] <= 100) levels[key] = raw[key]
  }
  return { tenantId, roomId, sessionId, eventId, source, kind: 'comment', text, nickname, userId, ...levels,
    occurredAt: Number.isFinite(raw.occurredAt) ? raw.occurredAt : now, receivedAt: now }
}

/** No backlog: busy/cooldown events are consumed and skipped immediately. */
export class BarragePipeline {
  constructor({ handle, emit = () => {}, now = Date.now, cooldownMs = 10000, ttlMs = 120000,
    maxSeen = 2000, maxSources = 100, rankCandidates, schedule, cancel } = {}) {
    if (!handle) throw new TypeError('handle is required')
    Object.assign(this, { handle, emit, now, cooldownMs, ttlMs, maxSeen, maxSources, rankCandidates, schedule, cancel })
    this.sources = new Map()
  }
  _emit(event) { try { this.emit(event) } catch {} }
  /** Early rejections were previously silent, so the operator could not tell
   * "no comments arrived" from "comments arrived and were discarded".
   */
  _ignored(status, scope) {
    this._emit({ type: 'barrage-ignored', status, tenantId: scope?.tenantId, roomId: scope?.roomId })
    return { status }
  }
  startSource(scope) {
    const normalized = { tenantId: id(scope.tenantId, 'tenantId'), roomId: id(scope.roomId, 'roomId'), sessionId: id(scope.sessionId, 'sessionId') }
    const key = keyOf(normalized)
    const previous = this.sources.get(key)
    if (!previous && this.sources.size >= this.maxSources) throw new Error('COLLECTOR_CAPACITY')
    previous?.controller.abort()
    const source = { ...normalized, immediate: scope.replyRules?.intervalMinutes === 0, generation: randomUUID(), controller: new AbortController(), seen: new Map(), busy: false, readyAt: 0 }
    this.sources.set(key, source)
    if (scope.replyRules && this.rankCandidates) {
      const current = () => this.sources.get(key) === source && !source.controller.signal.aborted
      const Replies = source.immediate ? BarrageReplyImmediate : BarrageReplyWindow
      source.window = new Replies({ rules: scope.replyRules, knowledge: scope.knowledge || '', ttlMs: this.ttlMs,
        signal: source.controller.signal, now: this.now, rank: this.rankCandidates, schedule: this.schedule, cancel: this.cancel,
        skip: (event,reason) => this._emit({type:'barrage-skipped',...event,reason}),
        deliver: async (event, onPrepared) => {
          try {
            const result = await this.handle(event,{signal:source.controller.signal,isCurrent:current,onPrepared})
            if (!current()) return
            if (['played','completed'].includes(result?.status)) this._emit({type:'barrage-handled',...event})
            else if (['skipped','busy','abandoned','stopped','unknown'].includes(result?.status)) {
              // 'unknown' means no terminal receipt arrived in the window; the reply
              // was never confirmed, which is a cancelled reply, not a failure.
              const reason = result.status === 'skipped' ? 'filtered' : result.status === 'unknown' ? 'abandoned' : result.status
              this._emit({type:'barrage-skipped',...event,reason})
            }
            else {
              // Any status outside the known set lands here; without the value a
              // failed reply is indistinguishable from a timeout.
              console.info(JSON.stringify({ event: 'barrage_reply_unhandled', timestamp: new Date().toISOString(),
                roomId: normalized.roomId, status: String(result?.status || 'none').slice(0, 40),
                error: String(result?.error || '').slice(0, 60) }))
              this._emit({type:'barrage-error',...normalized})
            }
            return result
          } catch { if (current()) this._emit({type:'barrage-error',...normalized}) }
        } })
    }
    return { ...normalized, generation: source.generation }
  }
  stopSource(scope) {
    const key = keyOf(scope), state = this.sources.get(key)
    if (state && state.generation === scope.generation) {
      state.controller.abort()
      this.sources.delete(key)
    }
  }
  async ingest(scope, raw) {
    const state = this.sources.get(keyOf(scope))
    const current = () => this.sources.get(keyOf(scope)) === state && !state?.controller.signal.aborted
    if (!state || state.generation !== scope.generation || state.sessionId !== scope.sessionId) return this._ignored('stale-source', scope)
    let event
    try { event = normalizeBarrage(state, raw, this.now()) } catch { return this._ignored('invalid', state) }
    const now = this.now()
    if (event.occurredAt < now - this.ttlMs || event.occurredAt > now + 30000) return this._ignored('expired', state)
    for (const [key, expires] of state.seen) if (expires <= now) state.seen.delete(key)
    const key = JSON.stringify([event.sessionId, event.source, event.eventId])
    if (state.seen.has(key)) return this._ignored('duplicate', state)
    state.seen.set(key, now + this.ttlMs)
    while (state.seen.size > this.maxSeen) state.seen.delete(state.seen.keys().next().value)
    this._emit({ type: 'barrage-received', ...event })
    if (state.window) return state.window.add(event)
    const skip = state.busy ? 'busy' : now < state.readyAt ? 'cooldown' : null
    if (skip) { this._emit({ type: 'barrage-skipped', ...event, reason: skip }); return { status: skip } }
    state.busy = true
    this._emit({ type: 'barrage', ...event })
    try {
      const result = await this.handle(event, { signal: state.controller.signal, isCurrent: current })
      if (!current()) return { status: 'stale-source' }
      state.readyAt = this.now() + this.cooldownMs
      this._emit({ type: 'barrage-handled', ...event })
      return { status: 'handled', result }
    } catch (error) {
      if (!current()) return { status: 'stale-source' }
      state.readyAt = this.now() + this.cooldownMs
      // Without the reason a failed reply is indistinguishable from a timeout.
      // The message never contains the comment text, only the failure cause.
      console.info(JSON.stringify({ event: 'barrage_handler_failed', timestamp: new Date().toISOString(),
        roomId: state.roomId, reason: String(error?.message || error).slice(0, 120), code: error?.code || null }))
      this._emit({ type: 'barrage-error', tenantId: state.tenantId, roomId: state.roomId, error: 'BARRAGE_HANDLER_FAILED' })
      return { status: 'failed' }
    } finally { state.busy = false }
  }
}
