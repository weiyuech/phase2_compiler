import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createSentenceCueCollector, punctuationSentenceEnds, TTS_SUBTITLE_EVENT } from '../server/tts-sentence-cues.js'
import { synthesizePreview } from '../server/preview-tts.js'
import { correctGeneratedAudioOnset, correctGeneratedAudioOnsetWithTiming } from '../server/generated-audio-onset.js'
import { generatedFixture } from './fixtures/generated-onset.js'

const word = (word, startTime, endTime) => ({ word, startTime, endTime })
const modern = text => createSentenceCueCollector('seed-tts-2.0', text)
function collect(collector, words) { collector.collect(TTS_SUBTITLE_EVENT, { words }) }

test('punctuation boundaries preserve decimals, abbreviations, commas and arbitrarily long clauses', () => {
  const text = 'Dr. Li says 3.14, fine.「下一句！？」价格１.５元；还有，' + '长'.repeat(700) + '。尾巴'
  const ends = punctuationSentenceEnds(text)
  let start = 0
  const pieces = ends.map(end => { const piece = text.slice(start, end); start = end; return piece })
  assert.deepEqual(pieces, ['Dr. Li says 3.14, fine.', '「下一句！？」', '价格１.５元；', '还有，' + '长'.repeat(700) + '。'])
  assert.deepEqual(punctuationSentenceEnds('hello, world\n继续，没有句号'), [])
})

test('global provider word times align original punctuation irrespective of audio or subtitle delivery order', () => {
  const cues = modern('第一句，继续。第二句！')
  collect(cues, [word('第二句！', 2.5, 3.5)])
  collect(cues, [word('第一句，', 0.2, 1), word('继续。', 1.1, 2)])
  assert.deepEqual(cues.finish(), [2000, 3500])
  assert.deepEqual(cues.finish(144), [1856, 3356])
})

test('modern original-word timestamps support numbers and do not treat decimal points as a sentence end', () => {
  const cues = modern('价格3.14元，今天。欢迎！')
  collect(cues, [word('价格', 0.1, 0.5), word('3.14', 0.5, 1), word('元，', 1, 1.3), word('今天。', 1.3, 2), word('欢迎！', 2.2, 3)])
  assert.deepEqual(cues.finish(), [2000, 3000])
})

test('legacy timestamp request supports literal words and safely declines ambiguous normalized text', () => {
  const cues = createSentenceCueCollector('seed-icl-1.0-concurr', '欢迎。你好！')
  assert.deepEqual(cues.audioParams, { enable_timestamp: true })
  cues.collect(351, { words: [word('欢迎。', 0.2, 1)] })
  cues.collect(351, { words: [word('你好！', 1.2, 2)] })
  assert.deepEqual(cues.finish(), [1000, 2000])
  const normalized = createSentenceCueCollector('seed-tts-1.0', '价格3元。欢迎！')
  normalized.collect(351, { text: '价格3元。欢迎！', words: [word('价格三元。', 0.2, 1), word('欢迎！', 1.2, 2)] })
  assert.deepEqual(normalized.finish(), [])
})

test('partial, duplicated, overlapping, malformed or unmatched alignment cannot create a cue', () => {
  for (const segments of [
    [[word('第一句。', 0.1, 1)]],
    [[word('第一句。', 0.1, 1)], [word('第一句。', 0.1, 1)], [word('第二句。', 1.2, 2)]],
    [[word('第一句。', 0.1, 1), word('第二句。', 0.9, 2)]],
    [[word('第一句。', -0.1, 1), word('第二句。', 1.2, 2)]],
    [[word('第一句。', 0.1, '1'), word('第二句。', 1.2, 2)]],
    [[word('第一句。', 0.1, 1), word('第二句。', 1.2, Infinity)]],
    [[word('第一句。', 0.1, 1), word('无关内容。', 1.2, 2)]],
  ]) {
    const cues = modern('第一句。第二句。')
    for (const words of segments) collect(cues, words)
    assert.deepEqual(cues.finish(), [])
  }
  const cues = modern('第一句。第二句。')
  collect(cues, [word('第一句。第二句。', 0.1, 3)])
  assert.deepEqual(cues.finish(), [3000], 'never interpolate a boundary inside a timestamped token')
})

test('unknown resources and absent timestamp support preserve empty cues', () => {
  const unknown = createSentenceCueCollector('custom-resource', '欢迎。')
  assert.deepEqual(unknown.audioParams, {})
  collect(unknown, [word('欢迎。', 0.1, 1)])
  assert.deepEqual(unknown.finish(), [])
  const unsupported = modern('欢迎。')
  collect(unsupported, [])
  unsupported.collect(351, { words: [word('欢迎。', 0.1, 1)] })
  assert.deepEqual(unsupported.finish(), [])
})

test('metadata bounds disable cues without throwing or retaining unbounded subtitle lists', () => {
  const cues = modern('欢迎。')
  collect(cues, [word('字'.repeat(32001), 0.1, 1)])
  collect(cues, [word('欢迎。', 0.1, 1)])
  assert.deepEqual(cues.finish(), [])
})

function frame(event, payload, audio = false) {
  const content = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload))
  const header = Buffer.alloc(16)
  header.set([0x11, audio ? 0xb4 : 0x94, audio ? 0 : 0x10, 0])
  header.writeInt32BE(event, 4)
  header.writeUInt32BE(0, 8)
  header.writeUInt32BE(content.length, 12)
  return Buffer.concat([header, content])
}

test('one whole synthesis and one final MP3 carry provider cues adjusted by exact onset trimming', async () => {
  const original = generatedFixture()
  const instances = []
  class Socket extends EventEmitter {
    constructor() { super(); instances.push(this); queueMicrotask(() => this.emit('open')) }
    send(data, callback) {
      this.request = JSON.parse(data.subarray(8).toString())
      callback?.()
      queueMicrotask(() => {
        this.emit('message', frame(352, original.subarray(0, 200), true))
        this.emit('message', frame(352, original.subarray(200), true))
        // Timestamp messages arriving after audio must still align to MP3 time.
        this.emit('message', frame(364, { words: [word('欢迎。', 0.4, 0.7), word('继续！', 0.8, 1)] }))
        this.emit('message', frame(152, { status_code: 20000000 }))
      })
    }
    terminate() { this.emit('close') }
  }
  const result = await synthesizePreview({
    profile: { voice: 'fixture', connection_options: { ttsResourceId: 'seed-tts-2.0' } },
    secrets: { ttsKey: 'fixture' }, text: '欢迎。继续！', sampleRate: 16000, WebSocketImpl: Socket,
  })
  assert.equal(instances.length, 1)
  assert.equal(instances[0].request.req_params.text, '欢迎。继续！')
  assert.equal(instances[0].request.req_params.audio_params.enable_subtitle, true)
  assert.equal(instances[0].request.req_params.audio_params.enable_timestamp, undefined)
  assert.equal(result.mime, 'audio/mpeg')
  const correction = await correctGeneratedAudioOnsetWithTiming(original, undefined, { shortenProviderPadding: true })
  assert.equal(correction.removedLeadingMs, 144)
  assert.deepEqual(result.bytes, correction.bytes)
  assert.deepEqual(result.sentenceEndMs, [556, 856])
  assert.deepEqual(await correctGeneratedAudioOnset(original, undefined, { shortenProviderPadding: true }), correction.bytes)
  assert.equal((await correctGeneratedAudioOnsetWithTiming(correction.bytes, undefined, { shortenProviderPadding: true })).removedLeadingMs, 0)
})
