import test from 'node:test'
import assert from 'node:assert/strict'
import { createSpeakerQueue } from '../server/runtime/speaker-queue.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function segment(id, source, { steps = 4, yields = true, delay = 4 } = {}) {
  return {
    id,
    source,
    async start({ signal, isPreemptRequested }) {
      for (let step = 1; step <= steps; step++) {
        await sleep(delay)
        if (signal.aborted) return { status: 'stopped' }
        if (yields && isPreemptRequested()) return { status: 'preempted' }
      }
      return { status: 'completed' }
    },
  }
}

test('a second base segment is refused while one owns the channel', async () => {
  const queue = createSpeakerQueue()
  const first = queue.play(segment('tour-1', 'tour'))
  const second = await queue.play(segment('tour-2', 'tour'))
  assert.equal(second.status, 'busy')
  assert.equal((await first).status, 'completed')
  queue.close()
})

test('a waiting barrage takes the channel at the base segment boundary', async () => {
  const queue = createSpeakerQueue()
  const base = queue.play(segment('tour-1', 'tour', { steps: 40, delay: 5 }))
  await sleep(12)
  const reply = queue.interrupt(segment('barrage-1', 'barrage', { steps: 3, delay: 5 }))
  const baseResult = await base
  const replyResult = await reply
  assert.equal(baseResult.status, 'preempted')
  assert.equal(replyResult.status, 'completed')
  const order = queue.history().map(item => `${item.id}:${item.status}`)
  assert.deepEqual(order, ['tour-1:preempted', 'barrage-1:completed'])
  queue.close()
})

test('a base segment that ignores the request degrades to sequential', async () => {
  const queue = createSpeakerQueue()
  const started = Date.now()
  const base = queue.play(segment('tour-1', 'tour', { steps: 6, delay: 8, yields: false }))
  const reply = queue.interrupt(segment('barrage-1', 'barrage', { steps: 1, delay: 1 }))
  const replyResult = await reply
  assert.equal(replyResult.status, 'completed')
  assert.ok(Date.now() - started >= 40, 'the reply waited for the whole segment')
  assert.equal((await base).status, 'completed')
  queue.close()
})

test('an expired reply is dropped instead of played late', async () => {
  const queue = createSpeakerQueue()
  const base = queue.play(segment('tour-1', 'tour', { steps: 20, delay: 5 }))
  const reply = queue.interrupt({ ...segment('barrage-1', 'barrage'), expiresAt: Date.now() })
  assert.equal((await reply).status, 'expired')
  // An expired reply must not cut the narration for nothing.
  assert.equal((await base).status, 'completed')
  queue.close()
})

test('stopping one source leaves the other source alone', async () => {
  const queue = createSpeakerQueue()
  const base = queue.play(segment('tour-1', 'tour', { steps: 40, delay: 5 }))
  await sleep(10)
  const reply = queue.interrupt(segment('barrage-1', 'barrage', { steps: 2, delay: 5 }))
  queue.stop('tour')
  assert.equal((await base).status, 'stopped')
  assert.equal((await reply).status, 'completed')
  queue.close()
})

test('stopping the barrage does not disturb the base segment', async () => {
  const queue = createSpeakerQueue()
  const base = queue.play(segment('tour-1', 'tour', { steps: 40, delay: 5 }))
  await sleep(10)
  const reply = queue.interrupt(segment('barrage-1', 'barrage', { steps: 40, delay: 5 }))
  await sleep(30)
  queue.stop('barrage')
  assert.equal((await reply).status, 'stopped')
  const baseResult = await base
  assert.ok(['preempted', 'completed'].includes(baseResult.status))
  queue.close()
})

test('the queue reports what is speaking and what is waiting', async () => {
  const queue = createSpeakerQueue()
  assert.deepEqual(queue.snapshot(), { active: null, pending: [], closed: false })
  const base = queue.play(segment('tour-1', 'tour', { steps: 20, delay: 5 }))
  await sleep(8)
  assert.equal(queue.snapshot().active.source, 'tour')
  const reply = queue.interrupt(segment('barrage-1', 'barrage', { steps: 1, delay: 1 }))
  assert.equal(queue.snapshot().pending.length, 1)
  await base; await reply
  assert.equal(queue.snapshot().active, null)
  queue.close()
})
