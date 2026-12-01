import { spawn } from 'node:child_process'

const PCM_FRAME_BYTES = 640
const MAX_URL_BYTES = 2048

export class LegacyAudioError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

const abortError = () => Object.assign(new Error('Operation aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
// The old app's decoder uses a stable AUDIO_CANCELLED code for cancellation;
// keep it distinct from the generic ABORT_ERR used elsewhere here.
const cancelledError = () => Object.assign(new Error('Audio preparation cancelled'),
  { name: 'AbortError', code: 'AUDIO_CANCELLED' })

function validAudioUrl(value) {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > MAX_URL_BYTES) return null
  let url
  try { url = new URL(value) } catch { return null }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) return null
  return url.href
}

export async function downloadLegacyAudio(url, { fetchImpl = fetch, maxBytes = 10 * 1024 * 1024,
  timeoutMs = 15000, signal } = {}) {
  if (signal?.aborted) throw abortError()
  const target = validAudioUrl(url)
  if (!target) throw new LegacyAudioError('AUDIO_DOWNLOAD_FAILED', 'Audio URL is invalid')
  const controller = new AbortController()
  const onAbort = () => controller.abort(signal.reason)
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(new LegacyAudioError('AUDIO_DOWNLOAD_TIMEOUT', 'Audio download timed out')), timeoutMs)
  timer.unref?.()
  try {
    const response = await fetchImpl(target, { signal: controller.signal, redirect: 'follow' })
    if (!response.ok || !response.body) throw new LegacyAudioError('AUDIO_DOWNLOAD_FAILED', 'Audio download failed')
    const limit = Number(response.headers.get('content-length'))
    if (Number.isFinite(limit) && limit > maxBytes) throw new LegacyAudioError('AUDIO_DOWNLOAD_TOO_LARGE', 'Audio file is too large')
    const reader = response.body.getReader()
    const chunks = []
    let size = 0
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new LegacyAudioError('AUDIO_DOWNLOAD_TOO_LARGE', 'Audio file is too large')
      }
      chunks.push(Buffer.from(value))
    }
    if (!size) throw new LegacyAudioError('AUDIO_DOWNLOAD_FAILED', 'Audio file is empty')
    return Buffer.concat(chunks, size)
  } catch (error) {
    if (signal?.aborted) throw abortError()
    if (error instanceof LegacyAudioError) throw error
    if (error?.name === 'AbortError') throw new LegacyAudioError('AUDIO_DOWNLOAD_TIMEOUT', 'Audio download timed out')
    throw new LegacyAudioError('AUDIO_DOWNLOAD_FAILED', 'Audio download failed')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Stream decoded PCM one chunk at a time, following src/tts/prepared-audio-router.js
 * `_decode` in the old app. `onChunk` is awaited, so a slow consumer applies
 * backpressure to ffmpeg instead of letting stdout grow without bound. The
 * last 16 KiB of stderr is kept so a failed decode says why it failed.
 */
export async function decodeLegacyMp3Stream(input, { onChunk, spawnImpl = spawn, ffmpegPath = 'ffmpeg',
  maxPcmBytes = 64 * 1024 * 1024, timeoutMs = 20000, signal } = {}) {
  if (!Buffer.isBuffer(input) || !input.length) throw new LegacyAudioError('AUDIO_DECODE_FAILED', 'Audio input is invalid')
  if (typeof onChunk !== 'function') throw new TypeError('onChunk is required')
  if (signal?.aborted) throw cancelledError()
  const args = ['-hide_banner', '-loglevel', 'error', '-f', 'mp3', '-i', 'pipe:0', '-vn',
    '-f', 's16le', '-acodec', 'pcm_s16le', '-ac', '1', '-ar', '16000', 'pipe:1']
  const child = spawnImpl(ffmpegPath, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  let total = 0
  let settled = false
  let rejectDone
  const done = new Promise((resolve, reject) => {
    rejectDone = reject
    child.once('error', reject)
    child.once('close', (code, exitSignal) => {
      if (signal?.aborted) reject(cancelledError())
      else if (code !== 0) reject(new LegacyAudioError('AUDIO_DECODE_FAILED',
        `ffmpeg audio conversion failed: ${stderr.trim() || `exit ${code} ${exitSignal || ''}`}`))
      else resolve()
    })
  })
  done.catch(() => {})
  const timer = setTimeout(() => {
    try { child.kill('SIGKILL') } catch {}
    rejectDone(new LegacyAudioError('AUDIO_DECODE_TIMEOUT', 'Audio decode timed out'))
  }, timeoutMs)
  timer.unref?.()
  const cancel = () => {
    try { child.kill('SIGKILL') } catch {}
    rejectDone(cancelledError())
  }
  signal?.addEventListener('abort', cancel, { once: true })
  const finishError = error => {
    try { child.kill('SIGKILL') } catch {}
    settled = true
    throw error
  }
  try {
    child.stderr?.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-16384) })
    child.stdin?.on('error', error => { if (error.code !== 'EPIPE') rejectDone(error) })
    if (signal?.aborted) throw cancelledError()
    child.stdin.end(input)
    for await (const chunk of child.stdout) {
      if (signal?.aborted || settled) throw cancelledError()
      total += chunk.length
      if (total > maxPcmBytes) finishError(new LegacyAudioError('AUDIO_DECODE_TOO_LARGE', 'Decoded audio is too large'))
      // Await the consumer: this is where backpressure reaches ffmpeg.
      await onChunk(chunk)
    }
    await done
  } catch (error) {
    try { child.kill('SIGKILL') } catch {}
    // A destroyed stream can surface a native AbortError. Callers key on the
    // stable AUDIO_CANCELLED code, the same one the old app uses.
    if (signal?.aborted) throw cancelledError()
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  }
}

export async function decodeLegacyMp3(input, { spawnImpl = spawn, ffmpegPath = 'ffmpeg',
  maxPcmBytes = 64 * 1024 * 1024, timeoutMs = 20000, signal } = {}) {
  if (!Buffer.isBuffer(input) || !input.length) throw new LegacyAudioError('AUDIO_DECODE_FAILED', 'Audio input is invalid')
  if (signal?.aborted) throw abortError()
  return await new Promise((resolve, reject) => {
    let settled = false
    const child = spawnImpl(ffmpegPath, ['-v', 'error', '-f', 'mp3', '-i', 'pipe:0', '-vn',
      '-f', 's16le', '-acodec', 'pcm_s16le', '-ac', '1', '-ar', '16000', 'pipe:1'],
    { stdio: ['pipe', 'pipe', 'ignore'] })
    const chunks = []
    let size = 0
    const finish = (error, pcm) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(pcm)
    }
    const onAbort = () => {
      try { child.kill('SIGKILL') } catch {}
      finish(abortError())
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      finish(new LegacyAudioError('AUDIO_DECODE_TIMEOUT', 'Audio decode timed out'))
    }, timeoutMs)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
    child.once('error', () => finish(new LegacyAudioError('AUDIO_DECODE_FAILED', 'ffmpeg could not start')))
    child.stdout.on('data', chunk => {
      if (settled) return
      size += chunk.length
      if (size > maxPcmBytes) {
        try { child.kill('SIGKILL') } catch {}
        finish(new LegacyAudioError('AUDIO_DECODE_TOO_LARGE', 'Decoded audio is too large'))
        return
      }
      chunks.push(Buffer.from(chunk))
    })
    child.stdout.once('error', () => finish(new LegacyAudioError('AUDIO_DECODE_FAILED', 'Unable to read decoded audio')))
    child.once('close', code => {
      if (settled) return
      if (code !== 0) return finish(new LegacyAudioError('AUDIO_DECODE_FAILED', 'ffmpeg could not decode audio'))
      const pcm = Buffer.concat(chunks, size)
      if (!pcm.length || pcm.length % 2) return finish(new LegacyAudioError('AUDIO_DECODE_FAILED', 'ffmpeg produced invalid PCM'))
      finish(null, pcm)
    })
    child.stdin.once('error', () => {})
    child.stdin.end(input)
  })
}

export function legacyPcmMessage(pcm, seq) {
  if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length > PCM_FRAME_BYTES || pcm.length % 2
    || !Number.isSafeInteger(seq) || seq < 1) {
    throw new LegacyAudioError('AUDIO_PCM_INVALID', 'Invalid PCM frame')
  }
  return { audio: { type: 'pcm', sample: '16', seq, data: pcm.toString('base64') } }
}

export const legacyPcmFrameBytes = PCM_FRAME_BYTES
