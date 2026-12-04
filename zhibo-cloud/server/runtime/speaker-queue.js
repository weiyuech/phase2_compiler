/**
 * One room, one speaker.
 *
 * A segment is anything that occupies the audio channel: a tour narration, a
 * transition loop, a stationary round, or a barrage reply. The queue guarantees
 * that only one of them is audible, and that a waiting barrage can take the
 * channel only at a boundary the current segment declares.
 *
 * Deliberate non-goals:
 * - No resume. When a base segment yields, its caller decides what comes next
 *   (the cursor advances; the interrupted sentence is never replayed).
 * - No mixing. Two segments never overlap.
 * - No timing estimate. A segment that ignores `isPreemptRequested` simply runs
 *   to completion, and the waiting reply becomes sequential — the safe fallback.
 */
export function createSpeakerQueue({ now = Date.now, maxPending = 4 } = {}) {
  let active = null
  let pending = []
  let closed = false
  const history = []

  // A reply that has already expired must never cost the base segment a
  // boundary: yielding for something that will be dropped just cuts a sentence.
  const hasLivePending = () => pending.some(entry => entry.expiresAt === undefined || now() < entry.expiresAt)

  function snapshot() {
    return {
      active: active ? { id: active.id, source: active.source, cutRequested: active.cutRequested } : null,
      pending: pending.map(item => ({ id: item.id, source: item.source, expiresAt: item.expiresAt })),
      closed,
    }
  }

  function record(entry, status, reason) {
    history.push({ id: entry.id, source: entry.source, status, reason, at: now() })
    if (history.length > 100) history.shift()
  }

  function settle(entry, result) {
    record(entry, result.status, result.reason)
    entry.resolve(result)
  }

  async function execute() {
    const current = active
    let result
    try {
      result = await current.start({
        signal: current.controller.signal,
        isPreemptRequested: () => current.cutRequested && hasLivePending(),
      })
    } catch (error) {
      result = { status: current.controller.signal.aborted ? 'stopped' : 'failed', error }
    }
    if (!result || typeof result.status !== 'string') result = { status: 'completed' }
    if (active === current) active = null
    settle(current, result)
    if (!closed && pending.length) drain()
  }

  function drain() {
    while (pending.length) {
      const next = pending.shift()
      if (next.expiresAt !== undefined && now() >= next.expiresAt) {
        settle(next, { status: 'expired', reason: 'reply-expired' })
        continue
      }
      active = { ...next, cutRequested: false }
      void execute()
      return
    }
  }

  /** Run a base segment. Refuses while another segment owns the channel. */
  function play(segment) {
    if (closed) return Promise.resolve({ status: 'closed' })
    if (active) return Promise.resolve({ status: 'busy' })
    return new Promise(resolve => {
      active = { ...segment, resolve, cutRequested: false, controller: new AbortController() }
      void execute()
    })
  }

  /** Queue an interrupting segment (barrage). It takes the channel at the next
   * boundary the active segment is willing to yield at, or immediately if the
   * channel is free. */
  function interrupt(segment) {
    if (closed) return Promise.resolve({ status: 'closed' })
    if (pending.length >= maxPending) return Promise.resolve({ status: 'busy', reason: 'queue-full' })
    return new Promise(resolve => {
      const entry = { ...segment, resolve, cutRequested: false, controller: new AbortController() }
      if (!active) {
        active = entry
        void execute()
        return
      }
      pending.push(entry)
      active.cutRequested = true
    })
  }

  /** Stop by source. `undefined` stops everything. Returns what it stopped. */
  function stop(source) {
    const stopped = []
    if (active && (source === undefined || active.source === source)) {
      active.controller.abort()
      stopped.push(active.id)
    }
    const kept = []
    for (const entry of pending) {
      if (source === undefined || entry.source === source) {
        entry.controller.abort()
        settle(entry, { status: 'stopped', reason: 'stopped-by-source' })
        stopped.push(entry.id)
      } else kept.push(entry)
    }
    pending = kept
    return { stopped }
  }

  function close() {
    if (closed) return
    stop(undefined)
    closed = true
  }

  return { play, interrupt, stop, close, snapshot, history: () => [...history] }
}
