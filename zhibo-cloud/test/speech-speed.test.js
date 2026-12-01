import test from 'node:test'
import assert from 'node:assert/strict'
import { speechRateFor, validSpeechSpeed } from '../server/speech-speed.js'

test('a room speed maps to a measured provider rate and never runs backwards', () => {
  assert.equal(speechRateFor(100), 0)
  assert.equal(speechRateFor(80), -23)
  assert.equal(speechRateFor(120), 13)
  let previous = -Infinity
  for (let speed = 80; speed <= 120; speed++) {
    const rate = speechRateFor(speed)
    assert.ok(rate >= previous, `${speed}% must not be slower than ${speed - 1}%`)
    previous = rate
  }
  // Anything outside the range falls back to the nearest end instead of throwing.
  assert.equal(speechRateFor(undefined), 0)
  assert.equal(speechRateFor(200), 13)
  assert.equal(speechRateFor(0), -23)
})

test('only whole percentages inside the recommended range are accepted', () => {
  for (const value of [80, 90, 100, 120]) assert.equal(validSpeechSpeed(value), true)
  for (const value of [79, 121, 90.5, '90', null, undefined, NaN]) assert.equal(validSpeechSpeed(value), false)
})
