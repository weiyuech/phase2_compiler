import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServiceReadiness } from '../server/service-readiness.js'

const mp3 = await readFile(new URL('./fixtures/tone.mp3', import.meta.url))
const tenantId = '11111111-1111-4111-8111-111111111111'
const roomId = '22222222-2222-4222-8222-222222222222'

function fixture({ secrets = { doubaoKey: 'model-test-key', ttsKey: 'voice-test-key' }, synthesize } = {}) {
  const calls = []
  const app = { database: { withTenant: async (_tenant, fn) => fn({ query: async (sql) => {
    if (sql.includes('FROM account_service_access')) return { rows: [{ byok_enabled: false, revision: 1 }] }
    if (sql.includes('FROM rooms')) return { rows: [{ id: roomId }] }
    if (sql.includes('FROM room_speech_profiles')) return { rows: [{ provider: 'doubao', model: 'test-model', voice: 'test-voice', fallback_provider: 'none', revision: 2, credentials_encrypted: 'fixture', connection_options: {} }] }
    if (sql.includes('FROM account_prompts')) return { rows: [] }
    throw new Error(`Unexpected fixture query: ${sql}`)
  } }) } }
  const vault = { open: () => secrets }
  const fetchImpl = async (_url, options) => {
    const prompt = JSON.parse(options.body).messages[0].content
    calls.push(prompt)
    const content = prompt.includes('"reply"') ? '{"reply":true}' : '欢迎来到体验区。'
    return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }), { status: 200 })
  }
  const voices = []
  const probe = createServiceReadiness({ app, vault, fetchImpl, synthesize: synthesize || (async input => {
    voices.push(input)
    return { mime: 'audio/mpeg', bytes: mp3 }
  }) })
  return { probe, calls, voices }
}

test('readiness probes the actual saved model and TTS for both room groups without broadcasting', async () => {
  const x = fixture()
  assert.deepEqual(await x.probe({ tenantId, roomId, kind: 'cruise' }), { ready: true })
  assert.deepEqual(await x.probe({ tenantId, roomId, kind: 'barrage' }), { ready: true })
  assert.equal(x.calls.length, 3)
  assert.equal(x.voices.length, 2)
  assert.ok(x.voices.every(call => call.sampleRate === 16000 && call.profile.voice === 'test-voice'))
})

test('readiness does not claim success when model credentials or robot audio fail', async () => {
  const noModel = fixture({ secrets: { ttsKey: 'voice-test-key' } })
  await assert.rejects(noModel.probe({ tenantId, roomId, kind: 'cruise' }), error => error.statusCode === 422 && !error.message.includes('model-test-key'))
  const invalidAudio = fixture({ synthesize: async () => ({ mime: 'audio/mpeg', bytes: Buffer.from('not mp3') }) })
  await assert.rejects(invalidAudio.probe({ tenantId, roomId, kind: 'barrage' }), error => error.statusCode === 422)
})
