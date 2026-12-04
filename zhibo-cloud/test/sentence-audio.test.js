import test from 'node:test'
import assert from 'node:assert/strict'
import { splitSentences, sentenceKey, createSentenceAudioCache, assembleSentences, voiceKeyFields } from '../server/runtime/sentence-audio.js'

const profile = { revision: 1, voice: 'BV700', connection_options: { endpoint: 'https://tts' } }
// 20 ms of 16 kHz mono s16 per unit keeps the arithmetic readable.
const pcmOf = ms => Buffer.alloc(ms * 32, 1)
const synth = () => { const calls = []; const fn = async text => { calls.push(text); return { pcm: pcmOf(20 * text.length) } }; fn.calls = calls; return fn }

test('sentence splitting is the old app rule: punctuation owns boundaries', () => {
  assert.deepEqual(splitSentences('第一句。第二句！第三句？'), ['第一句。', '第二句！', '第三句？'])
  assert.deepEqual(splitSentences('好。这是一句完整的话。'), ['好。', '这是一句完整的话。'], 'the old app does not merge short sentences')
  assert.deepEqual(splitSentences('价格是3.14元。下一句。'), ['价格是3.14元。', '下一句。'], 'a decimal is not a boundary')
  assert.deepEqual(splitSentences('访问example.com。下一句。'), ['访问example.com。', '下一句。'], 'a host name is not a boundary')
  assert.deepEqual(splitSentences('他说“你好。”然后走了。'), ['他说“你好。”', '然后走了。'], 'a closing quote belongs to the sentence')
  assert.deepEqual(splitSentences('第一句……第二句。'), ['第一句……第二句。'], 'ellipsis is absorbed, never a boundary')
  assert.deepEqual(splitSentences('   '), [])
  assert.deepEqual(splitSentences('没有标点的一句话'), ['没有标点的一句话'])
  const long = '甲，'.repeat(300) + '结束。'
  assert.ok(splitSentences(long).every(part => Array.from(part).length <= 500), 'a 500-code-point cap')
})

test('boundaries come from sample counts, so they are exact', async () => {
  const cache = createSentenceAudioCache()
  const result = await assembleSentences({ text: '第一句。第二句！', profile, speed: 100, cache, synthesizeSentence: synth() })
  // 4 chars * 20 ms = 80 ms, 4 chars * 20 ms = 80 ms
  assert.deepEqual(result.sentenceEndMs, [80, 160])
  assert.equal(result.durationMs, 160)
  assert.equal(result.pcm.length, 160 * 32)
})

test('editing one sentence re-synthesises only that sentence', async () => {
  const cache = createSentenceAudioCache()
  const first = synth()
  await assembleSentences({ text: '第一句。第二句！', profile, speed: 100, cache, synthesizeSentence: first })
  assert.deepEqual(first.calls, ['第一句。', '第二句！'])

  const second = synth()
  const result = await assembleSentences({ text: '第一句。第二句改过了！', profile, speed: 100, cache, synthesizeSentence: second })
  assert.deepEqual(second.calls, ['第二句改过了！'], 'the untouched sentence is served from the cache')
  assert.equal(result.synthesized, 1)
  // The cached sentence contributes exactly the same bytes, so the seam is clean.
  assert.equal(result.pcm.length, (80 + 7 * 20) * 32)
})

test('a voice, speed or endpoint change invalidates every sentence', async () => {
  const cache = createSentenceAudioCache()
  await assembleSentences({ text: '第一句。', profile, speed: 100, cache, synthesizeSentence: synth() })
  for (const changed of [
    { profile: { ...profile, voice: 'BV002' }, speed: 100 },
    { profile: { ...profile, connection_options: { ...profile.connection_options, ttsResourceId: 'r2' } }, speed: 100 },
    { profile: { ...profile, connection_options: { endpoint: 'https://tts2' } }, speed: 100 },
    { profile, speed: 90 },
  ]) {
    const fn = synth()
    await assembleSentences({ text: '第一句。', ...changed, cache, synthesizeSentence: fn })
    assert.deepEqual(fn.calls, ['第一句。'], `changed input must not be served from cache: ${JSON.stringify(changed)}`)
  }
})

test('the cache is byte bounded and never evicts a buffer still in use', () => {
  const cache = createSentenceAudioCache({ maxBytes: 300 })
  const held = cache.insert('a', Buffer.alloc(100))
  cache.insert('b', Buffer.alloc(100)).release()
  cache.insert('c', Buffer.alloc(100)).release()
  cache.insert('d', Buffer.alloc(100))?.release()
  assert.ok(cache.acquire('a'), 'the held entry survived')
  held.release()
  assert.equal(cache.insert('huge', Buffer.alloc(400)), null, 'an oversized buffer is refused, not forced in')
})

test('an aborted assembly stops before synthesising the rest', async () => {
  const controller = new AbortController()
  const fn = async text => { controller.abort(); return { pcm: pcmOf(40) } }
  await assert.rejects(() => assembleSentences({ text: '第一句。第二句。第三句。', profile, speed: 100,
    cache: createSentenceAudioCache(), synthesizeSentence: fn, signal: controller.signal }))
})

test('the key uses the old app seven voice fields', () => {
  assert.deepEqual(Object.keys(voiceKeyFields(profile, 100)),
    ['voiceType', 'resourceId', 'cluster', 'speedRatio', 'volumeRatio', 'sampleRate', 'url'])
})

test('cache keys are tenant scoped', () => {
  const a = sentenceKey({ text: '同一句。', profile, speed: 100, tenantId: 'tenant-a', roomId: 'r1' })
  const b = sentenceKey({ text: '同一句。', profile, speed: 100, tenantId: 'tenant-b', roomId: 'r1' })
  const c = sentenceKey({ text: '同一句。', profile, speed: 100, tenantId: 'tenant-a', roomId: 'r2' })
  assert.notEqual(a, b, 'different tenants never share a cached sentence')
  assert.notEqual(a, c, 'different rooms never share a cached sentence')
})
