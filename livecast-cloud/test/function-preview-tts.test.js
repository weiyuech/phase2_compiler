import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { synthesizePreview, ttsReady } from '../server/preview-tts.js'
import { V3_EVENTS } from '../../src/tts/volcengine-v3-protocol.js'
import { generatedFixture } from './fixtures/generated-onset.js'
import { correctGeneratedAudioOnset } from '../server/generated-audio-onset.js'

// Same V3 event frame layout as the existing desktop protocol; no real socket or provider.
function frame(event, payload, audio = false) {
  const content = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload))
  const header = Buffer.alloc(16)
  header.set([0x11, audio ? 0xb4 : 0x94, audio ? 0 : 0x10, 0])
  header.writeInt32BE(event, 4)
  header.writeUInt32BE(0, 8)
  header.writeUInt32BE(content.length, 12)
  return Buffer.concat([header, content])
}
function fixture(scenario) {
  const instances = []
  class Socket extends EventEmitter {
    constructor(url, options) { super(); this.url = url; this.options = options; instances.push(this); queueMicrotask(() => this.emit('open')) }
    send(data, callback) { this.payload = JSON.parse(data.subarray(8).toString()); callback?.(); queueMicrotask(() => scenario(this)) }
    terminate() { this.terminated = true; this.emit('close') }
  }
  return { Socket, instances }
}
const profile = { voice: 'fixture-voice', connection_options: { ttsAuthMode: 'api-key', ttsResourceId: 'seed-tts-1.0', ttsTimeoutMs: 1000 } }
const secrets = { ttsKey: 'fixture-api-key' }
const done = socket => socket.emit('message', frame(V3_EVENTS.SESSION_FINISHED, { status_code: 20000000 }))

test('function preview TTS uses existing V3 API-key protocol and collects bounded MP3 without playback', async () => {
  const { Socket, instances } = fixture(socket => { socket.emit('message', frame(V3_EVENTS.TTS_RESPONSE, Buffer.from('fixture-mp3'), true)); done(socket) })
  const result = await synthesizePreview({ profile, secrets, text: '模拟预听', WebSocketImpl: Socket })
  assert.equal(result.mime, 'audio/mpeg'); assert.equal(result.bytes.toString(), 'fixture-mp3')
  assert.equal(instances[0].url, 'wss://openspeech.bytedance.com/api/v3/tts/unidirectional/stream')
  assert.equal(instances[0].options.headers['X-Api-Key'], 'fixture-api-key')
  assert.equal(instances[0].options.headers['X-Api-App-Id'], undefined)
  assert.equal(instances[0].options.followRedirects, false)
  assert.equal(instances[0].options.maxPayload, 8 * 1024 * 1024)
  assert.equal(instances[0].payload.req_params.text, '模拟预听')
  assert.equal(instances[0].payload.req_params.audio_params.format, 'mp3')
  assert.equal(instances[0].terminated, true)
})

test('function preview TTS ignores historical auth and requires an API key for every stored mode', async () => {
  const historicalProfile = { ...profile, connection_options: { ...profile.connection_options, ttsAuthMode: 'legacy' } }
  const historical = { ttsAppId: 'fixture-app', ttsAccessToken: 'fixture-access' }
  for (const savedProfile of [profile, historicalProfile]) {
    assert.equal(ttsReady(savedProfile, historical), false)
    await assert.rejects(synthesizePreview({ profile: savedProfile, secrets: historical, text: '模拟' }), /TTS API Key/)
  }
  const { Socket, instances } = fixture(socket => { socket.emit('message', frame(V3_EVENTS.TTS_RESPONSE, Buffer.from('fixture'), true)); done(socket) })
  await synthesizePreview({ profile: historicalProfile, secrets: { ...historical, ...secrets }, text: '模拟', WebSocketImpl: Socket })
  assert.equal(instances[0].options.headers['X-Api-Key'], 'fixture-api-key')
  assert.equal(instances[0].options.headers['X-Api-App-Id'], undefined)
  assert.equal(instances[0].options.headers['X-Api-Access-Key'], undefined)
})

test('finished provider audio is corrected before preview and robot callers receive it', async () => {
  const original = generatedFixture()
  const { Socket } = fixture(socket => {
    for (const part of [original.subarray(0, 100), original.subarray(100)]) socket.emit('message', frame(V3_EVENTS.TTS_RESPONSE, part, true))
    done(socket)
  })
  const generated = await synthesizePreview({ profile, secrets, text: '模拟预听', sampleRate: 16000, WebSocketImpl: Socket })
  assert.notDeepEqual(generated.bytes, original)
  assert.deepEqual(generated.bytes, await correctGeneratedAudioOnset(original, undefined, { shortenProviderPadding: true }))
})

test('function preview TTS rejects long text and cumulative audio above 8 MiB', async () => {
  const { Socket, instances } = fixture(socket => {
    socket.emit('message', frame(V3_EVENTS.TTS_RESPONSE, Buffer.alloc(5 * 1024 * 1024), true))
    socket.emit('message', frame(V3_EVENTS.TTS_RESPONSE, Buffer.alloc(4 * 1024 * 1024), true))
    done(socket)
  })
  await assert.rejects(synthesizePreview({ profile, secrets, text: 'a'.repeat(4001), WebSocketImpl: Socket }), /4000/)
  assert.equal(instances.length, 0)
  await assert.rejects(synthesizePreview({ profile, secrets, text: '模拟', WebSocketImpl: Socket }), /8 MiB/)
  assert.equal(instances[0].terminated, true)
})

test('function preview TTS refuses empty or failed completion and never forwards provider error details', async () => {
  for (const scenario of [
    done,
    socket => socket.emit('message', frame(V3_EVENTS.SESSION_FINISHED, { status_code: 123, message: 'private-provider-detail' })),
    socket => socket.emit('error', new Error('private-provider-detail')),
    socket => socket.emit('message', Buffer.from('bad-frame')),
    socket => socket.emit('close'),
  ]) {
    const { Socket, instances } = fixture(scenario)
    await assert.rejects(synthesizePreview({ profile, secrets, text: '模拟', WebSocketImpl: Socket }), error => {
      assert.match(error.message, /TTS 合成失败/); assert.ok(!error.message.includes('private-provider-detail')); return true
    })
    assert.equal(instances[0].terminated, true)
  }
})

test('function preview TTS abort and timeout terminate the provider session', async () => {
  const controller = new AbortController()
  const aborted = fixture(() => controller.abort())
  await assert.rejects(synthesizePreview({ profile, secrets, text: '模拟', signal: controller.signal, WebSocketImpl: aborted.Socket }), /取消/)
  assert.equal(aborted.instances[0].terminated, true)
  const timeout = fixture(() => {})
  await assert.rejects(synthesizePreview({ profile: { ...profile, connection_options: { ...profile.connection_options, ttsTimeoutMs: 1 } }, secrets, text: '模拟', WebSocketImpl: timeout.Socket }), /超时/)
  assert.equal(timeout.instances[0].terminated, true)
})
