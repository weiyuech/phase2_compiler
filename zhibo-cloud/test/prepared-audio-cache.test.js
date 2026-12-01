import test from 'node:test'
import assert from 'node:assert/strict'
import { createPreparedAudioCache, preparedAudioKey } from '../server/runtime/prepared-audio-cache.js'

const profile = { revision: 3, voice: 'BV700_streaming', connection_options: { endpoint: 'https://tts' } }
const key = over => preparedAudioKey({ text: '你好。', profile, speed: 100, source: 'tour', ...over })

test('the key carries a voice snapshot and the speed', () => {
  const base = key({})
  assert.notEqual(base, key({ text: '你好！' }), 'text changes the key')
  assert.notEqual(base, key({ speed: 90 }), 'speed changes the key')
  assert.notEqual(base, key({ source: 'transit' }), 'source changes the key')
  assert.notEqual(base, key({ profile: { ...profile, voice: 'BV002' } }), 'voice changes the key')
  assert.notEqual(base, key({ profile: { ...profile, revision: 4 } }), 'any settings edit changes the key')
  assert.notEqual(base, key({ profile: { ...profile, connection_options: { endpoint: 'https://tts2' } } }), 'endpoint changes the key')
  assert.equal(base, key({}), 'identical input is the same key')
})

test('a miss then a hit returns the same audio without re-synthesising', () => {
  const cache = createPreparedAudioCache({ maxBytes: 1024 })
  assert.equal(cache.acquire('a'), null)
  const stored = cache.insert('a', { bytes: Buffer.alloc(100), sentenceEndMs: [500], durationMs: 500 })
  assert.ok(stored)
  stored.release()
  const hit = cache.acquire('a')
  assert.equal(hit.bytes.length, 100)
  assert.deepEqual(hit.sentenceEndMs, [500])
  assert.equal(cache.stats().hits, 1)
  assert.equal(cache.stats().misses, 1)
  hit.release()
})

test('eviction never takes an entry a playback still holds', () => {
  const cache = createPreparedAudioCache({ maxBytes: 300 })
  const held = cache.acquire('a')
  assert.equal(held, null)
  const a = cache.insert('a', { bytes: Buffer.alloc(100) })
  // Keep a live reference, as a playing segment would.
  const b = cache.insert('b', { bytes: Buffer.alloc(100) })
  b.release()
  cache.insert('c', { bytes: Buffer.alloc(100) })
  cache.insert('d', { bytes: Buffer.alloc(100) })
  assert.ok(cache.acquire('a'), 'the held entry survived the eviction')
  a.release()
})

test('an entry larger than the whole budget is refused instead of clearing the cache', () => {
  const cache = createPreparedAudioCache({ maxBytes: 100 })
  cache.insert('small', { bytes: Buffer.alloc(50) }).release()
  assert.equal(cache.insert('huge', { bytes: Buffer.alloc(200) }), null)
  assert.ok(cache.acquire('small'), 'the existing entry was left alone')
  assert.equal(cache.stats().entries, 1)
})
