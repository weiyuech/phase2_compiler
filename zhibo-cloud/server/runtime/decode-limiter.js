const abortError = () => Object.assign(new Error('Audio preparation cancelled'),
  { name: 'AbortError', code: 'AUDIO_CANCELLED' })

/**
 * Bounded decoder slots, ported from src/tts/prepared-audio-cache.js
 * (`_decodeSlot` / `_releaseDecodeSlot`). Every running ffmpeg is one slot;
 * a finished decode transfers its slot directly to the next waiter instead of
 * releasing and reacquiring, so concurrency never exceeds the limit.
 *
 * The old app uses 2 decoders and at most 32 queued requests. It rejects a
 * 33rd rather than growing the queue. An aborted waiter never consumes a slot.
 */
export function createDecodeLimiter({ concurrency = 2, maxWaiters = 32 } = {}) {
  const limit = Math.max(1, concurrency)
  let active = 0
  const waiters = []
  let closed = false

  async function acquire(signal) {
    if (signal?.aborted || closed) throw abortError()
    if (active < limit) { active += 1; return release }
    if (waiters.length >= maxWaiters) throw Object.assign(new Error('音频准备队列已满'), { code: 'AUDIO_PREPARE_QUEUE_FULL' })
    await new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal }
      waiter.abort = () => {
        const index = waiters.indexOf(waiter)
        if (index >= 0) waiters.splice(index, 1)
        reject(abortError())
      }
      signal?.addEventListener('abort', waiter.abort, { once: true })
      waiters.push(waiter)
    })
    if (signal?.aborted || closed) throw abortError()
    // The slot was transferred to this waiter; ownership is now ours.
    return release
  }

  function release() {
    const next = waiters.shift()
    if (!next) { active -= 1; return }
    next.signal?.removeEventListener('abort', next.abort)
    next.resolve()
  }

  function close() {
    closed = true
    for (const waiter of waiters.splice(0)) {
      waiter.signal?.removeEventListener('abort', waiter.abort)
      waiter.reject(abortError())
    }
  }

  return {
    acquire, close,
    stats: () => ({ active, waiting: waiters.length, limit, closed }),
  }
}
