import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { decodeLegacyMp3Stream } from '../server/runtime/legacy-audio.js'

function fakeSpawn(chunks, { code = 0, stderr = '', onChunk = null } = {}) {
  return () => {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.killed = false
    child.kill = () => { child.killed = true; return true }
    setImmediate(async () => {
      if (stderr) child.stderr.write(stderr)
      for (const chunk of chunks) {
        if (onChunk) await onChunk(chunk)
        child.stdout.write(chunk)
        await new Promise(resolve => setImmediate(resolve))
      }
      child.stdout.end()
      child.emit('close', code, null)
    })
    return child
  }
}

test('streamed PCM is delivered chunk by chunk in order', async () => {
  const chunks = [Buffer.from([1, 2]), Buffer.from([3, 4, 5, 6])]
  const seen = []
  const total = await decodeLegacyMp3Stream(Buffer.from('mp3'), {
    spawnImpl: fakeSpawn(chunks),
    onChunk: async chunk => { seen.push(Buffer.from(chunk)) },
  })
  assert.equal(total, undefined, 'the stream caller owns the bytes')
  assert.deepEqual(seen, chunks)
})

test('the consumer applies backpressure to ffmpeg', async () => {
  const order = []
  const chunks = [Buffer.from([1, 2]), Buffer.from([3, 4])]
  await decodeLegacyMp3Stream(Buffer.from('mp3'), {
    spawnImpl: fakeSpawn(chunks, {
      onChunk: async () => { order.push('before'); await new Promise(resolve => setTimeout(resolve, 5)) },
    }),
    onChunk: async () => { order.push('after') },
  })
  assert.deepEqual(order, ['before', 'after', 'before', 'after'], 'each chunk is awaited before the next is produced')
})

test('a failed decode carries the last stderr, not a generic error', async () => {
  await assert.rejects(() => decodeLegacyMp3Stream(Buffer.from('mp3'), {
    spawnImpl: fakeSpawn([], { code: 1, stderr: 'Invalid data found when processing input' }),
    onChunk: () => {},
  }), /Invalid data found when processing input/)
})

test('aborting kills ffmpeg and raises AUDIO_CANCELLED', async () => {
  const controller = new AbortController()
  let child
  const spawnImpl = () => { child = fakeSpawn([Buffer.from([1, 2])])(); return child }
  const pending = decodeLegacyMp3Stream(Buffer.from('mp3'), {
    spawnImpl,
    onChunk: async () => { controller.abort(); await new Promise(resolve => setTimeout(resolve, 20)) },
    signal: controller.signal,
  })
  await assert.rejects(() => pending, error => error.code === 'AUDIO_CANCELLED')
  assert.equal(child.killed, true, 'ffmpeg was killed')
})
