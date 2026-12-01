import test from 'node:test'
import assert from 'node:assert/strict'
import { correctGeneratedAudioOnset } from '../server/generated-audio-onset.js'
import { decodedPcm, generatedFixture } from './fixtures/generated-onset.js'

function rms(pcm, fromMs, toMs) {
  let sum = 0
  for (let sample = fromMs * 16; sample < toMs * 16; sample++) sum += pcm.readFloatLE(sample * 4) ** 2
  return Math.sqrt(sum / ((toMs - fromMs) * 16))
}

test('isolated generated burst is attenuated while MPEG payload, duration and later decoded speech are preserved', async () => {
  for (const rate of [16000, 24000]) {
    const original = generatedFixture({ rate })
    const corrected = await correctGeneratedAudioOnset(original)
    assert.notDeepEqual(corrected, original)
    assert.equal(corrected.length, original.length)
    const start = original.indexOf(Buffer.from([0xff, 0xf3]))
    const frameSize = 72000 * 64 / rate
    for (let i = 0; i < corrected.length; i++) {
      const delta = original[i] ^ corrected[i]
      if (!delta) continue
      assert.ok(i >= start && i < start + 8 * frameSize)
      const offset = (i - start) % frameSize
      assert.ok((offset === 7 && !(delta & 0xfc)) || (offset === 8 && !(delta & 3)))
    }
    const before = decodedPcm(original), after = decodedPcm(corrected)
    assert.equal(after.length, before.length)
    assert.ok(rms(after, 55, 125) < 0.05 * rms(before, 55, 125))
    assert.deepEqual(after.subarray(350 * 16 * 4), before.subarray(350 * 16 * 4))
    assert.deepEqual(await correctGeneratedAudioOnset(Buffer.from(original)), corrected)
    assert.deepEqual(await correctGeneratedAudioOnset(Buffer.from(corrected)), corrected)
  }
})

test('weak evidence or unsupported framing preserves every byte', async () => {
  for (const fixture of [generatedFixture({ dc: 0 }), generatedFixture({ frequency: 2400 }), generatedFixture({ laterSound: false })]) {
    assert.equal(await correctGeneratedAudioOnset(fixture), fixture)
  }
  const protectedFrames = generatedFixture()
  protectedFrames[protectedFrames.indexOf(Buffer.from([0xff, 0xf3])) + 1] = 0xf2
  assert.equal(await correctGeneratedAudioOnset(protectedFrames), protectedFrames)
  const incomplete = generatedFixture().subarray(0, 1000)
  assert.equal(await correctGeneratedAudioOnset(incomplete), incomplete)
})

test('fresh generated padding can be shortened while encoded speech and decoded consonants survive the cut', async () => {
  const original = generatedFixture()
  const corrected = await correctGeneratedAudioOnset(original)
  const options = { shortenProviderPadding: true }
  const shortened = await correctGeneratedAudioOnset(original, undefined, options)
  const before = decodedPcm(corrected), after = decodedPcm(shortened)
  const removed = before.length - after.length
  assert.equal(removed, 144 * 16 * 4)
  assert.deepEqual(after.subarray(108 * 16 * 4), before.subarray(removed + 108 * 16 * 4))
  assert.deepEqual(shortened.subarray(13), corrected.subarray(corrected.length - shortened.length + 13))
  assert.deepEqual(await correctGeneratedAudioOnset(shortened, undefined, options), shortened)

  const earlyTreble = generatedFixture({ frequency: 2400 })
  assert.equal(await correctGeneratedAudioOnset(earlyTreble, undefined, options), earlyTreble)
})

test('an unavailable decoder preserves playback and retries the same clip once it recovers', async t => {
  const original = generatedFixture({ frequency: 680 })
  const warning = t.mock.method(console, 'warn', () => {})
  const originalPath = process.env.PATH
  try {
    process.env.PATH = '/missing-livecast-test-decoder'
    assert.strictEqual(await correctGeneratedAudioOnset(original), original)
    assert.strictEqual(await correctGeneratedAudioOnset(original), original)
    assert.equal(warning.mock.callCount(), 1)
    assert.deepEqual(warning.mock.calls[0].arguments, ['TTS 音频起始段暂时无法检查，使用原始音频'])
    await assert.rejects(correctGeneratedAudioOnset(original, AbortSignal.abort()), { name: 'AbortError' })
  } finally {
    process.env.PATH = originalPath
  }
  assert.notDeepEqual(await correctGeneratedAudioOnset(original), original)
})
