import test from 'node:test'
import assert from 'node:assert/strict'
import { snapToGaps, silenceGaps, snapCuesToSilence } from '../server/audio-silence.js'

test('a cue moves to the nearest silence start inside the search window', () => {
  assert.deepEqual(snapToGaps([1000, 3000], [[1200, 1500], [3300, 3600]]), [1200, 3300])
})

test('a cue with no silence nearby keeps its provider time', () => {
  assert.deepEqual(snapToGaps([1000], [[1800, 2000]]), [1000])
  assert.deepEqual(snapToGaps([1000], []), [1000])
})

test('snapped cues stay strictly increasing', () => {
  const result = snapToGaps([1000, 1010], [[1000, 1200]])
  assert.equal(result[0], 1000)
  assert.ok(result[1] > result[0])
})

function pcm(blocks) {
  const samples = []
  for (const [ms, amplitude] of blocks) {
    const count = Math.round(ms * 8)
    for (let i = 0; i < count; i++) samples.push(amplitude)
  }
  const buffer = Buffer.alloc(samples.length * 4)
  samples.forEach((value, index) => buffer.writeFloatLE(value, index * 4))
  return buffer
}

test('silence runs shorter than the minimum are ignored', () => {
  const gaps = silenceGaps(pcm([[500, 0.3], [300, 0], [500, 0.3]]))
  assert.deepEqual(gaps, [[500, 800]])
  assert.deepEqual(silenceGaps(pcm([[500, 0.3], [60, 0], [500, 0.3]])), [])
})

test('an all-silent or empty buffer produces no gaps', () => {
  assert.deepEqual(silenceGaps(pcm([[500, 0]])), [])
  assert.deepEqual(silenceGaps(Buffer.alloc(0)), [])
})

test('snapping is skipped for missing input and never throws on bad audio', async () => {
  assert.deepEqual(await snapCuesToSilence(Buffer.alloc(0), [1, 2]), [1, 2])
  assert.deepEqual(await snapCuesToSilence(Buffer.from('not audio'), [1, 2]), [1, 2])
  assert.deepEqual(await snapCuesToSilence(Buffer.from('x'), []), [])
})

test('boundary detection returns nothing for unusable input instead of throwing', async () => {
  const { detectSentenceBoundaries } = await import('../server/audio-silence.js')
  assert.deepEqual(await detectSentenceBoundaries(Buffer.alloc(0)), [])
  assert.deepEqual(await detectSentenceBoundaries(Buffer.from('not audio')), [])
})
