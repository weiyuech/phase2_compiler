import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'

const analysisRate = 16000
const windowSamples = 160
const analysisWindows = 90
const bitrates = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
const decisions = new Map()
const pending = new Map()
let nextWarningTime = 0
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

function framePrefix(bytes) {
  let start = 0
  if (bytes.toString('ascii', 0, 3) === 'ID3') {
    if (bytes.length < 10 || ![2, 3, 4].includes(bytes[3]) || bytes.subarray(6, 10).some(value => value & 0x80)) return null
    start = 10 + (bytes[6] << 21) + (bytes[7] << 14) + (bytes[8] << 7) + bytes[9]
    if (bytes[3] === 4 && (bytes[5] & 0x10)) start += 10
  }
  // Only raw-timed, unprotected MPEG-2 Layer III mono. Gapless metadata can
  // shift decoded sample zero relative to the first audio frame.
  if (['Info', 'Xing'].includes(bytes.toString('ascii', start + 13, start + 17))
    || bytes.toString('ascii', start + 36, start + 40) === 'VBRI') return null
  const offsets = []
  let end = start, rate
  do {
    if (end + 13 > bytes.length || bytes[end] !== 0xff || bytes[end + 1] !== 0xf3 || (bytes[end + 3] >> 6) !== 3) return null
    const descriptor = bytes[end + 2]
    const frameRate = [22050, 24000, 16000][(descriptor >> 2) & 3]
    const bitrate = bitrates[descriptor >> 4]
    if (![16000, 24000].includes(frameRate) || !bitrate || (rate && rate !== frameRate)) return null
    rate = frameRate
    offsets.push(end)
    end += Math.floor(72000 * bitrate / rate) + ((descriptor >> 1) & 1)
    if (end > bytes.length) return null
  } while (offsets.length * 576 < rate * 0.9)
  return { offsets, start, end, rate }
}

function decodePrefix(bytes) {
  return new Promise((resolve, reject) => {
    const child = execFile('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-xerror',
      '-f', 'mp3', '-threads', '1', '-i', 'pipe:0', '-t', '0.9', '-ac', '1', '-ar', String(analysisRate),
      '-f', 'f32le', 'pipe:1'], { encoding: 'buffer', timeout: 4000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 },
    (error, stdout) => {
      if (error) return reject(error)
      resolve(stdout)
    })
    // The child exits first on decoder failure or timeout.
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error) })
    child.stdin.end(bytes)
  })
}

function median(values) {
  const ordered = values.sort((a, b) => a - b)
  return ordered[Math.floor(ordered.length / 2)]
}

// Hann-windowed energy in 180–1000 Hz relative to all energy above 80 Hz.
// Goertzel evaluates only the low-frequency DFT bins; Parseval gives the total.
function burstBandFraction(pcm, first, end) {
  const samples = pcm.subarray(first * windowSamples, end * windowSamples)
  const n = samples.length
  const mean = samples.reduce((sum, x) => sum + x, 0) / n
  const windowed = new Float64Array(n)
  let squares = 0, dc = 0, nyquist = 0
  for (let i = 0; i < n; i++) {
    const v = (samples[i] - mean) * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)))
    windowed[i] = v
    squares += v * v
    dc += v
    nyquist += (i % 2 ? -v : v)
  }
  let above80 = (n * squares + dc * dc + nyquist * nyquist) / 2 - dc * dc
  let band = 0
  for (let k = 1; k * analysisRate <= 1000 * n; k++) {
    const coefficient = 2 * Math.cos(2 * Math.PI * k / n)
    let prev = 0, prev2 = 0
    for (const sample of windowed) {
      const next = sample + coefficient * prev - prev2
      prev2 = prev
      prev = next
    }
    const power = prev * prev + prev2 * prev2 - coefficient * prev * prev2
    if (k * analysisRate < 80 * n) above80 -= power
    if (k * analysisRate >= 180 * n) band += power
  }
  return band / Math.max(above80, 1e-15)
}

function analyzeOnset(bytes) {
  const pcm = new Float64Array(analysisWindows * windowSamples)
  const ac = [], dc = []
  for (let w = 0; w < analysisWindows; w++) {
    let sum = 0, squares = 0
    for (let i = w * windowSamples; i < (w + 1) * windowSamples; i++) {
      const sample = bytes.readFloatLE(i * 4)
      pcm[i] = sample
      sum += sample
      squares += sample * sample
    }
    const mean = sum / windowSamples
    dc.push(mean)
    ac.push(10 * Math.log10(Math.max(1e-20, squares / windowSamples - mean * mean)))
  }
  const quietMs = findQuietBreak(pcm, ac, dc)
  // A corrected provider startup is nearly silent, then develops a small
  // negative DC offset before speech. Measure AC so that DC cannot hide a
  // weak consonant or be mistaken for the start of a word.
  const firstActivity = ac.findIndex(value => value >= -50)
  const hasProviderPadding = Math.max(...ac.slice(0, 9)) < -80
    && median(dc.slice(24, 29)) - median(dc.slice(0, 3)) < -0.0045
    && Math.max(...ac.slice(35)) > -34
  return { quietMs, paddingMs: hasProviderPadding ? Math.max(0, firstActivity * 10) : 0 }
}

function findQuietBreak(pcm, ac, dc) {
  if (Math.max(...ac.slice(0, 3)) > -58 || Math.max(...ac.slice(0, 16)) < -40 || Math.max(...ac.slice(35)) <= -34) return 0
  const first = ac.findIndex(value => value > -45)
  if (first < 3 || first > 12) return 0
  for (let w = first + 1; w + 7 <= 31; w++) {
    if (ac[w - 1] < -46 || !ac.slice(w, w + 7).every(value => value < -46)) continue
    if (median(dc.slice(w, w + 7)) - median(dc.slice(0, 3)) >= -0.0045) return 0
    return burstBandFraction(pcm, first, w) >= 0.65 ? w * 10 : 0
  }
  return 0
}

function remember(key, decision) {
  if (!decisions.has(key) && decisions.size >= 1024) decisions.delete(decisions.keys().next().value)
  decisions.set(key, decision)
}

function skipInspection() {
  const now = Date.now()
  if (now >= nextWarningTime) {
    nextWarningTime = now + 60000
    console.warn('TTS 音频起始段暂时无法检查，使用原始音频')
  }
  return { quietMs: 0, paddingMs: 0 }
}

async function inspectPrefix(key, bytes) {
  if (decisions.has(key)) return decisions.get(key)
  if (pending.has(key)) return pending.get(key)
  if (pending.size >= 8) return skipInspection()
  const job = decodePrefix(bytes).then(pcm => {
    if (pcm.length !== analysisWindows * windowSamples * 4) return skipInspection()
    const decision = analyzeOnset(pcm)
    remember(key, decision)
    return decision
  }, skipInspection).finally(() => pending.delete(key))
  pending.set(key, job)
  return job
}

function shortenPadding(bytes, prefix, paddingMs) {
  const { rate, offsets } = prefix
  // Three granules cover the silent primer and decoder overlap. Keep that
  // interval plus 70 ms of quiet before even low-level speech activity.
  const frameMs = 576000 / rate
  const frames = Math.floor(Math.min(144, paddingMs - 70 - 3 * frameMs) / frameMs)
  if (frames < 2) return { bytes, removedLeadingMs: 0 }
  // A prior trim already supplied a silent primer. Reprocessing that stream
  // must leave the remaining lead-in alone.
  if (bytes.subarray(offsets[0] + 4, offsets[0] + 13).every(value => value === 0)) return { bytes, removedLeadingMs: 0 }
  const first = offsets[frames]
  // If the primer payload can contain a full MPEG-2 reservoir, every later
  // frame can still reach all its original main data. Its own side info is
  // cleared so that it decodes to silence without referencing removed frames.
  if (offsets[frames + 1] - first - 13 < 255) return { bytes, removedLeadingMs: 0 }
  // Generated MP3s need only raw audio frames. Omitting the provider's ID3
  // header also avoids carrying stale duration/seek tags into the new stream.
  const shortened = Buffer.from(bytes.subarray(first))
  shortened.fill(0, 4, 13)
  return { bytes: shortened, removedLeadingMs: frames * frameMs }
}

export async function correctGeneratedAudioOnset(bytes, signal, { shortenProviderPadding = false } = {}) {
  return (await correctGeneratedAudioOnsetWithTiming(bytes, signal, { shortenProviderPadding })).bytes
}

// Timestamp consumers must subtract actual removed MPEG sample time, not a
// byte ratio (ID3 removal is not audio time). The existing Buffer API stays intact.
export async function correctGeneratedAudioOnsetWithTiming(bytes, signal, { shortenProviderPadding = false } = {}) {
  signal?.throwIfAborted()
  const prefix = framePrefix(bytes)
  if (!prefix) return { bytes, removedLeadingMs: 0 }
  const { offsets, start, end, rate } = prefix
  const originalPrefix = bytes.subarray(start, end)
  const { quietMs, paddingMs } = await inspectPrefix(digest(originalPrefix), originalPrefix)
  signal?.throwIfAborted()
  if (!quietMs) return shortenProviderPadding ? shortenPadding(bytes, prefix, paddingMs) : { bytes, removedLeadingMs: 0 }
  const result = Buffer.from(bytes)
  for (let k = 0; k < offsets.length; k++) {
    const centerMs = ((k + 0.5) * 576 + 529) * 1000 / rate
    // MP3 overlap-add smooths the recovery inside the measured quiet break.
    const reduction = centerMs <= quietMs + 10 ? 48 : centerMs <= quietMs + 46 ? 12 : 0
    if (!reduction) break
    // MPEG-2 mono has one granule. global_gain occupies bits 30–37 of its
    // side information. One step is 2^(1/4) in amplitude (~1.5 dB).
    const p = offsets[k] + 7
    const gain = ((result[p] & 3) << 6) | (result[p + 1] >> 2)
    const next = Math.max(0, gain - reduction)
    result[p] = (result[p] & 0xfc) | (next >> 6)
    result[p + 1] = (result[p + 1] & 3) | ((next & 63) << 2)
  }
  if (!shortenProviderPadding) return { bytes: result, removedLeadingMs: 0 }
  const correctedPrefix = result.subarray(start, end)
  const corrected = await inspectPrefix(digest(correctedPrefix), correctedPrefix)
  signal?.throwIfAborted()
  return shortenPadding(result, prefix, corrected.paddingMs)
}
