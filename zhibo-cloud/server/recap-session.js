import { analyzeBarrageRecap } from './barrage-recap-analysis.js'
import { fail } from './validation.js'

// Active buffers are bounded by the existing worker limit. Finished sessions
// share a separate limit so that room turnover cannot grow memory indefinitely.
const MAX_COMMENTS = 10000
const MAX_TEXT_UNITS = 1024 * 1024 // at most 2 MiB of UTF-16 text
const MAX_ENDED = 16
const RETENTION_MS = 15 * 60 * 1000

function clearInputs(session) {
  session.texts.length = 0
  session.knowledge = ''
}

export function recordComment(session, text) {
  session.totalSeen++
  // Preserve a contiguous prefix even if a shorter later comment would fit.
  if (session.total < session.totalSeen - 1 || session.total >= MAX_COMMENTS ||
      session.textUnits + text.length > MAX_TEXT_UNITS) return
  session.texts.push(text)
  session.total++
  session.textUnits += text.length
}

export class BarrageRecaps {
  ended = new Map()

  begin(key, sessionId, knowledge) {
    this.remove(key)
    return { sessionId, knowledge, texts: [], textUnits: 0, total: 0, totalSeen: 0 }
  }

  end(key, session) {
    session.expiresAt = Date.now() + RETENTION_MS
    session.timer = setTimeout(() => {
      if (this.ended.get(key) === session) this.remove(key)
    }, RETENTION_MS)
    session.timer.unref()
    this.ended.set(key, session)
    if (this.ended.size > MAX_ENDED) this.remove(this.ended.keys().next().value)
  }

  remove(key) {
    const session = this.ended.get(key)
    if (!session) return
    this.ended.delete(key)
    clearTimeout(session.timer)
    session.controller?.abort()
    clearInputs(session)
    session.report = null
  }

  find(key, sessionId) {
    const session = this.ended.get(key)
    if (session && Date.now() >= session.expiresAt) {
      this.remove(key)
      return null
    }
    return session?.sessionId === sessionId ? session : null
  }

  require(key, sessionId) {
    const session = this.find(key, sessionId)
    if (!session) fail(410, '本场弹幕复盘已清除或过期')
    return session
  }

  offer(key, sessionId) {
    const session = this.find(key, sessionId)
    if (!session) return null
    return { sessionId, total: session.total, totalSeen: session.totalSeen,
      truncated: session.total < session.totalSeen, generated: Boolean(session.report),
      expiresAt: new Date(session.expiresAt).toISOString() }
  }

  async generate(key, sessionId) {
    const session = this.require(key, sessionId)
    if (session.report) return session.report
    if (!session.generating) {
      session.controller = new AbortController()
      session.generating = (async () => {
        let analysis
        try {
          analysis = await analyzeBarrageRecap(session.texts, session.knowledge, { signal: session.controller.signal })
        } catch {
          this.require(key, sessionId)
          fail(503, '暂时无法生成弹幕复盘，请稍后重试')
        }
        // A different tab may have discarded this recap or started a new session.
        this.require(key, sessionId)
        clearInputs(session)
        const { total, related, unrelated, suggestions, hasKnowledge } = analysis
        session.report = { total, related, unrelated, suggestions, hasKnowledge, sessionId, totalSeen: session.totalSeen,
          truncated: session.total < session.totalSeen }
        return session.report
      })().finally(() => { session.generating = null; session.controller = null })
    }
    return session.generating
  }

  discard(key, sessionId) {
    this.require(key, sessionId)
    this.remove(key)
    return { discarded: true }
  }

  clear() {
    for (const key of this.ended.keys()) this.remove(key)
  }
}
