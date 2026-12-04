import test from 'node:test'
import assert from 'node:assert/strict'
import { createDecodeLimiter } from '../server/runtime/decode-limiter.js'

const tick = () => new Promise(resolve => setImmediate(resolve))

test('a finished decode transfers its slot, never exceeding the limit', async () => {
  const limiter = createDecodeLimiter({ concurrency: 2 })
  const first = await limiter.acquire()
  const second = await limiter.acquire()
  const third = limiter.acquire()
  await tick()
  assert.deepEqual(limiter.stats(), { active: 2, waiting: 1, limit: 2, closed: false })

  first()
  const thirdRelease = await third
  assert.equal(limiter.stats().active, 2, 'the slot transferred; active never became 3')
  second()
  thirdRelease()
  assert.equal(limiter.stats().active, 0)
})

test('an aborted waiter is removed and never consumes a slot', async () => {
  const limiter = createDecodeLimiter({ concurrency: 1 })
  const held = await limiter.acquire()
  const controller = new AbortController()
  const pending = limiter.acquire(controller.signal).then(() => 'granted', error => error.code)
  await tick()
  assert.equal(limiter.stats().waiting, 1)
  controller.abort()
  assert.equal(await pending, 'AUDIO_CANCELLED')
  assert.equal(limiter.stats().waiting, 0)
  held()
  assert.equal(limiter.stats().active, 0)
})

test('the waiting queue is capped', async () => {
  const limiter = createDecodeLimiter({ concurrency: 1, maxWaiters: 2 })
  const held = await limiter.acquire()
  const a = limiter.acquire()
  const b = limiter.acquire()
  const c = limiter.acquire().then(() => 'ok', error => error.code)
  await tick()
  assert.equal(limiter.stats().waiting, 2)
  assert.equal(await c, 'AUDIO_PREPARE_QUEUE_FULL')

  held()
  const releaseA = await a
  releaseA()
  const releaseB = await b
  releaseB()
  assert.equal(limiter.stats().active, 0)
})
