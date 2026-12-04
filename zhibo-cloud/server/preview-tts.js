import WebSocket from 'ws'
import { randomUUID } from 'node:crypto'
import { V3_EVENTS, buildV3TextFrame, parseV3Frame, inferV3ResourceId } from '../../src/tts/volcengine-v3-protocol.js'
import { correctGeneratedAudioOnsetWithTiming } from './generated-audio-onset.js'
import { createSentenceCueCollector } from './tts-sentence-cues.js'

// This adapter only collects MP3 bytes. It has no device, live collector or playback dependency.
const endpoint = 'wss://openspeech.bytedance.com/api/v3/tts/unidirectional/stream'
export function ttsReady(profile, secrets) {
  return Boolean(profile?.voice && secrets.ttsKey)
}
export async function synthesizePreview({ profile, secrets, text, signal, sampleRate = 24000, speechRate = 0, streamingTimeout = false, WebSocketImpl = WebSocket }) {
  signal?.throwIfAborted()
  if (![16000, 24000].includes(sampleRate)) throw new Error('不支持的 TTS 采样率')
  if (!Number.isInteger(speechRate) || speechRate < -50 || speechRate > 100) throw new Error('不支持的语速')
  if (!ttsReady(profile, secrets)) throw new Error('请保存本组音色与 TTS API Key')
  if (!text?.trim() || text.length > 4000) throw new Error('预听文本须为 1–4000 字符')
  const options = profile.connection_options ?? {}
  const headers = {
    'X-Api-Resource-Id': options.ttsResourceId || inferV3ResourceId(options.ttsCluster),
    'X-Api-Request-Id': randomUUID(),
    'X-Control-Require-Usage-Tokens-Return': 'text_words',
    'X-Api-Key': secrets.ttsKey,
  }
  const cues = createSentenceCueCollector(headers['X-Api-Resource-Id'], text)
  const generated = await new Promise((resolve, reject) => {
    const chunks = []; let bytes = 0, settled = false, socket, timer
    const finish = (error, audio) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      try { socket?.terminate() } catch {}
      chunks.length = 0
      if (error) reject(error); else resolve(audio)
    }
    const failure = () => finish(new Error('TTS 合成失败，请检查本组音色、资源 ID 与鉴权设置'))
    const temporaryFailure = () => finish(Object.assign(new Error('TTS 合成暂时不可用'), { code: 'PROVIDER_TEMPORARILY_UNAVAILABLE' }))
    const cancel = () => finish(new Error('预听已取消'))
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) return cancel()
    timer = setTimeout(() => finish(Object.assign(new Error('TTS 预听合成超时'), { code: 'PROVIDER_TEMPORARILY_UNAVAILABLE' })), options.ttsTimeoutMs ?? 30000)
    try { socket = new WebSocketImpl(endpoint, { headers, maxPayload: 8 * 1024 * 1024, followRedirects: false }) }
    catch { failure(); return }
    socket.on('open', () => {
      if (settled) return
      try {
        socket.send(buildV3TextFrame({ user: { uid: 'miaofei_simulation' }, req_params: {
          text, speaker: profile.voice, audio_params: { format: 'mp3', sample_rate: sampleRate, speech_rate: speechRate, loudness_rate: 0, ...cues.audioParams },
        } }), error => { if (error) failure() })
      } catch { failure() }
    })
    socket.on('message', data => {
      if (settled) return
      try {
        const frame = parseV3Frame(data)
        if (frame.messageType === 0x0f) return failure()
        cues.collect(frame.event, frame.json)
        if (frame.event === V3_EVENTS.TTS_RESPONSE && frame.payload.length) {
          bytes += frame.payload.length
          if (bytes > 8 * 1024 * 1024) return finish(new Error('预听音频超过 8 MiB 限制，请缩短文本'))
          chunks.push(Buffer.from(frame.payload))
          // Whole-round preparation has its own deadline. Allow a progressing
          // stream to run longer than one provider response timeout.
          if (streamingTimeout) timer.refresh()
        }
        if (frame.event === V3_EVENTS.SESSION_FINISHED) {
          if (!bytes || (frame.json?.status_code != null && frame.json.status_code !== 20000000)) return failure()
          finish(null, Buffer.concat(chunks))
        }
      } catch { failure() }
    })
    socket.on('unexpected-response', (_request, response) => {
      response.on('error', failure)
      if (response.statusCode === 429 || response.statusCode >= 500) temporaryFailure()
      else failure()
      response.destroy()
    })
    socket.on('error', error => {
      if (['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(error?.code)) temporaryFailure()
      else failure()
    })
    socket.on('close', () => { if (!settled) failure() })
  })
  // Shorten only on fresh generation, before playback and archive metadata
  // are calculated from the finished MP3.
  const corrected = await correctGeneratedAudioOnsetWithTiming(generated, signal, { shortenProviderPadding: true })
  return { mime: 'audio/mpeg', bytes: corrected.bytes, sentenceEndMs: cues.finish(corrected.removedLeadingMs) }
}
