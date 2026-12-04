import test from 'node:test'
import assert from 'node:assert/strict'
import { createSpeechArbiter, SPEECH_PRIORITY } from '../server/runtime/speech-arbiter.js'

test('priority matches the old app: barrage above cruise above transit', () => {
  assert.deepEqual(SPEECH_PRIORITY, { transit: 1, cruise: 2, barrage: 3 })
})

test('cruise holds its sentence when a barage reply becomes ready', async () => {
  const arbiter = createSpeechArbiter()
  const cruise = arbiter.createJob({ role: 'cruise' })
  assert.equal(await cruise.acquire(), true, 'cruise takes the lease')
  assert.equal(arbiter.activeRole, 'cruise')

  const barrage = arbiter.createJob({ role: 'barrage' })
  const granted = barrage.acquire()
  await Promise.resolve()
  assert.equal(arbiter.activeRole, 'cruise', 'mid-sentence takeover is forbidden')
  let settled = false
  granted.then(() => { settled = true })
  await Promise.resolve()
  assert.equal(settled, false, 'the barrage job is still waiting')

  cruise.boundary(true)
  assert.equal(await granted, true, 'the barrage takes the next boundary')
  assert.equal(arbiter.activeRole, 'barrage')
  arbiter.close()
})

test('the suspended narration resumes at the following boundary', async () => {
  const arbiter = createSpeechArbiter()
  const resumed = []
  const cruise = arbiter.createJob({ role: 'cruise', resume: () => resumed.push('cruise') })
  await cruise.acquire()
  const barrage = arbiter.createJob({ role: 'barrage', pause: () => resumed.push('pause-cruise') })
  const pending = barrage.acquire()
  cruise.boundary(true)
  await pending
  assert.equal(arbiter.activeRole, 'barrage')

  barrage.boundary(false)
  barrage.finish()
  assert.equal(arbiter.activeRole, 'cruise', 'the point narration goes on')
  // A boundary yield needs no pause/resume: no sentence was in flight when the
  // lease changed hands. pause/resume is only for a mid-sentence MP3 takeover.
  assert.ok(!resumed.includes('pause-cruise'), 'no mid-sentence pause was needed')
  arbiter.close()
})

test('a lower-priority ready job never takes the speaker from a higher one', async () => {
  const arbiter = createSpeechArbiter()
  const barrage = arbiter.createJob({ role: 'barrage' })
  await barrage.acquire()
  const cruise = arbiter.createJob({ role: 'cruise' })
  const pending = cruise.acquire()
  await Promise.resolve()
  barrage.boundary(true)
  assert.equal(arbiter.activeRole, 'barrage')
  let settled = false
  pending.then(() => { settled = true })
  await Promise.resolve()
  assert.equal(settled, false)
  arbiter.close()
})

test('transit is lower than cruise and yields at a boundary', async () => {
  const arbiter = createSpeechArbiter()
  const transit = arbiter.createJob({ role: 'transit' })
  await transit.acquire()
  const cruise = arbiter.createJob({ role: 'cruise' })
  const pending = cruise.acquire()
  await Promise.resolve()
  assert.equal(arbiter.activeRole, 'transit')
  transit.boundary(true)
  assert.equal(await pending, true)
  assert.equal(arbiter.activeRole, 'cruise')
  arbiter.close()
})

test('a pause reason blocks a role even when it is ready', async () => {
  const arbiter = createSpeechArbiter()
  const cruise = arbiter.createJob({ role: 'cruise' })
  arbiter.setPauseReason('tour', ['cruise'], true)
  const pending = cruise.acquire()
  await Promise.resolve()
  assert.equal(arbiter.activeRole, null)
  arbiter.setPauseReason('tour', ['cruise'], false)
  assert.equal(await pending, true)
  arbiter.close()
})

test('stationary and tour points share the cruise role', async () => {
  const arbiter = createSpeechArbiter()
  const stationary = arbiter.createJob({ role: 'cruise' })
  await stationary.acquire()
  const tour = arbiter.createJob({ role: 'cruise' })
  const pending = tour.acquire()
  await Promise.resolve()
  assert.equal(arbiter.activeRole, 'cruise', 'both are peers under one lease')
  stationary.finish()
  assert.equal(await pending, true, 'the next point takes over in order')
  arbiter.close()
})
