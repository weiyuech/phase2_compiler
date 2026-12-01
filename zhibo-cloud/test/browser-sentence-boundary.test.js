import test from 'node:test'
import assert from 'node:assert/strict'
import { nextSentenceEnd, boundaryReached } from '../web/src/browser-sentence-boundary.js'

test('download readiness selects a future reliable punctuation cue, never a passed one', () => {
  assert.equal(nextSentenceEnd([400, 800, 1200], 600, 1500), 800)
  assert.equal(nextSentenceEnd([400, 800, 1200], 790, 1500), 1200)
  assert.equal(nextSentenceEnd([400, 800, 1200], 1210, 1500), null)
  assert.equal(nextSentenceEnd([], 100, 1500), null)
  assert.equal(nextSentenceEnd(undefined, 100, 1500), null)
  assert.equal(nextSentenceEnd([1500], 100, 1500), null)
})

test('a throttled media-clock callback skips a missed boundary', () => {
  assert.equal(boundaryReached(800, 790), false)
  assert.equal(boundaryReached(800, 810), true)
  assert.equal(boundaryReached(800, 1100), false)
  assert.equal(boundaryReached(null, 1100), false)
})
