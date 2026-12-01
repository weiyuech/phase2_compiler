import { randomUUID } from 'node:crypto'

/**
 * One speaker lease across every audio source.
 *
 * This is the target server's counterpart of src/tts/speech-coordinator.js in
 * the old app, with the host/operator pause reasons removed because this server
 * has no co-host. The reference server instead cuts one continuous stream at
 * sentence_end_ms; that is a different mechanism and is deliberately NOT used
 * here. Here each sentence is its own unit and arbitration happens at every
 * sentence boundary.
 *
 *   transit 1 < cruise 2 < barrage 3
 *
 * 'cruise' is shared by stationary narration and tour points: they are peers
 * and never run at the same time. Transit belongs to the tour only.
 */
export const SPEECH_PRIORITY = Object.freeze({ transit: 1, cruise: 2, barrage: 3 })

export function createSpeechArbiter({ now = () => Date.now(), onEvent = () => {} } = {}) {
  const jobs = new Set()
  const pauses = new Map()
  let active = null
  let serial = 0
  let pumping = false
  let repump = false

  function blocked(job) {
    return [...pauses.values()].some(roles => roles.has(job.role))
  }

  function call(job, method) {
    try {
      Promise.resolve(job[method]?.()).catch(() => job.cancel())
    } catch {
      job.cancel()
    }
  }

  function suspend(job) {
    if (!job.suspended && job.granted && job.inSentence) {
      job.suspended = true
      call(job, 'pause')
    }
  }

  function pump() {
    if (pumping) { repump = true; return }
    pumping = true
    try {
      do {
        repump = false
        const old = active
        if (old && (old.closed || blocked(old))) {
          suspend(old)
          active = null
        }
        const candidates = [...jobs]
          .filter(job => !job.closed && job.ready && !blocked(job))
          .sort((a, b) => SPEECH_PRIORITY[b.role] - SPEECH_PRIORITY[a.role] || a.order - b.order)
        const winner = candidates[0]
        const current = active
        if (current && winner && winner !== current && SPEECH_PRIORITY[winner.role] > SPEECH_PRIORITY[current.role]) {
          // The speaking sentence keeps the lease. A ready higher-priority job
          // wins at the NEXT boundary, never by cutting a sentence in half.
          if (current.kind === 'tts' && current.inSentence && !current.suspended) continue
          suspend(current)
          active = null
        }
        if (!active && winner && !winner.closed) {
          active = winner
          if (winner.suspended) { winner.suspended = false; call(winner, 'resume') }
          winner.granted = true
          const waited = winner.waitingAt === undefined ? 0 : now() - winner.waitingAt
          winner.waitingAt = undefined
          onEvent({ type: 'handoff', role: winner.role, kind: winner.kind, waited })
        }
        if (active) {
          if (active.waiters.length) active.inSentence = true
          for (const resolve of active.waiters.splice(0)) resolve(true)
        }
      } while (repump)
    } finally {
      pumping = false
    }
  }

  function close(job, reason) {
    if (job.closed) return
    job.closed = true
    job.ready = false
    jobs.delete(job)
    if (active === job) {
      active = null
      pump()
    }
    onEvent({ type: 'close', role: job.role, reason })
  }

  function createJob({ id = randomUUID(), role = 'cruise', kind = 'tts', signal, pause, resume } = {}) {
    if (!Object.hasOwn(SPEECH_PRIORITY, role)) throw new Error('UNKNOWN_SPEECH_ROLE')
    const job = {
      id, role, kind, signal, pause, resume,
      order: serial++, ready: false, granted: false, suspended: false,
      closed: false, inSentence: false, waiters: [],
      get active() { return !job.closed && active === job },
      acquire: () => {
        if (job.closed || signal?.aborted) return Promise.resolve(false)
        job.ready = true
        const result = new Promise(resolve => job.waiters.push(resolve))
        pump()
        if (!job.active) job.waitingAt ??= now()
        return result
      },
      /** Call AFTER advancing the sentence cursor. The ready continuation joins
       * the same arbitration pass, so a waiting reply can take this boundary. */
      boundary: (nextReady = false, { hold = false } = {}) => {
        if (job.closed) return
        if (active === job) active = null
        job.granted = false
        job.suspended = false
        job.inSentence = false
        job.ready = nextReady || hold
        pump()
      },
      finish: () => close(job, 'completed'),
      cancel: () => close(job, 'cancelled'),
    }
    job.onAbort = job.cancel
    signal?.addEventListener('abort', job.onAbort, { once: true })
    jobs.add(job)
    if (signal?.aborted) job.cancel()
    return job
  }

  function setPauseReason(reason, roles, enabled) {
    if (enabled) pauses.set(reason, new Set(roles))
    else pauses.delete(reason)
    pump()
  }

  return {
    createJob, setPauseReason,
    get activeRole() { return active?.role ?? null },
    get activeJob() { return active ?? null },
    close: () => { for (const job of [...jobs]) close(job, 'arbiter-closed') },
  }
}
