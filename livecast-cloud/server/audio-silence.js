import { execFile } from 'node:child_process'

// Provider sentence times mark the end of the last phoneme, which in measured
// samples lands 0-500ms before the real pause (2026-11-17: three takes, last
// boundary off by 300-500ms). Cutting there clips the tail of a syllable, so each
// cue is moved to the start of the nearest measured silence.
const RATE = 8000
const FRAME = 80
// Measured provider times land 0-500ms before the pause, so look further forward
// than back; a late cue must not be pulled onto the previous sentence's pause.
const FORWARD_MS = 700
const BACKWARD_MS = 300
// Measured sentence pauses are 600-900ms and comma pauses about 460ms, while
// stop-consonant dips are ~120ms. A 250ms floor keeps those dips out.
const MIN_SILENCE_MS = 250

export function snapToGaps(cues, gaps, { forwardMs = FORWARD_MS, backwardMs = BACKWARD_MS } = {}) {
  let previous = 0
  const result = []
  for (const cue of cues) {
    let best = null
    for (const [start] of gaps) {
      const delta = start - cue
      if (delta < -backwardMs || delta > forwardMs) continue
      const score = delta >= 0 ? delta : -delta * 2
      if (!best || score < best.score) best = { start, score }
    }
    const snapped = best ? best.start : cue
    const value = snapped > previous ? snapped : cue > previous ? cue : previous + 1
    result.push(value)
    previous = value
  }
  return result
}

function decode(bytes, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error',
      '-f', 'mp3', '-i', 'pipe:0', '-ac', '1', '-ar', String(RATE), '-f', 'f32le', 'pipe:1'],
    { encoding: 'buffer', timeout: 8000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 },
    (error, stdout) => { if (error) reject(error); else resolve(stdout) })
    const abort = () => { try { child.kill('SIGKILL') } catch {} }
    signal?.addEventListener('abort', abort, { once: true })
    child.on('exit', () => signal?.removeEventListener('abort', abort))
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error) })
    child.stdin.end(bytes)
  })
}

export function silenceGaps(pcm) {
  const samples = new Float32Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 4))
  const levels = []
  for (let i = 0; i + FRAME <= samples.length; i += FRAME) {
    let sum = 0
    for (let k = 0; k < FRAME; k++) sum += samples[i + k] * samples[i + k]
    levels.push(Math.sqrt(sum / FRAME))
  }
  if (!levels.length) return []
  const ordered = [...levels].sort((a, b) => a - b)
  const loud = ordered[Math.floor(ordered.length * 0.95)] || 0
  if (!loud) return []
  const quiet = loud * 0.1
  const gaps = []
  for (let i = 0; i < levels.length; i++) {
    if (levels[i] > quiet) continue
    let j = i
    while (j + 1 < levels.length && levels[j + 1] <= quiet) j++
    if ((j - i + 1) * 10 >= MIN_SILENCE_MS) gaps.push([i * 10, (j + 1) * 10])
    i = j
  }
  return gaps
}

/** Best effort: any failure keeps the provider times, never blocks playback. */
export async function snapCuesToSilence(bytes, cues, { signal, durationMs, maxDurationMs = 240000 } = {}) {
  if (!Array.isArray(cues) || !cues.length || !Buffer.isBuffer(bytes) || !bytes.length) return cues
  if (cues.length > 200) return cues
  // Decoding is linear in length; a very long round would spend seconds here.
  if (Number.isFinite(durationMs) && durationMs > maxDurationMs) return cues
  try {
    signal?.throwIfAborted()
    const gaps = silenceGaps(await decode(bytes, signal))
    if (!gaps.length) return cues
    return snapToGaps(cues, gaps)
  } catch { return cues }
}

/** Boundaries for an asset nobody has annotated: every measured pause start.
 * A continuous track (music, unbroken speech) yields none, which is exactly the
 * signal that it cannot host an interruption. */
export async function detectSentenceBoundaries(bytes, { durationMs, signal } = {}) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) return []
  try {
    signal?.throwIfAborted()
    const gaps = silenceGaps(await decode(bytes, signal))
    return gaps.map(([start]) => start)
      .filter(ms => ms >= 800 && (!Number.isFinite(durationMs) || ms <= durationMs - 400))
  } catch { return [] }
}
