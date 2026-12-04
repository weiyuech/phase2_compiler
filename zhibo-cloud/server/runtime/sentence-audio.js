import { createHash } from 'node:crypto'

const SAMPLE_RATE = 16000
const BYTES_PER_SAMPLE = 2
const BYTES_PER_MS = (SAMPLE_RATE * BYTES_PER_SAMPLE) / 1000 // 32 bytes per ms

/**
 * Sentence-level audio assembly.
 *
 * The robot's playback end is fixed: it receives one continuous 16 kHz PCM
 * stream, 640-byte frames, 20 ms apart. Anything we hand it must therefore be
 * *one* buffer with no seams — a segment that is re-synthesised whenever a
 * single character changes cannot avoid seams, which is exactly the stutter the
 * old app showed after a small edit.
 *
 * So the unit of synthesis and caching is the sentence, and the unit of delivery
 * is the assembled buffer:
 *
 *   text → sentences → (cache | synthesise) per sentence → concatenate PCM
 *
 * Concatenating PCM is sample-exact, so a sentence that did not change
 * contributes exactly the same bytes as last time and the seam is inaudible.
 * Boundaries are counted in samples, not read back from the provider, so they
 * stay exact even when one sentence is cached and the next is fresh.
 */

// Ported verbatim from src/tts/sentence-preparation.js (old app, 2026-11-24).
// No local refinements: what the old app considers one sentence is what this
// server synthesises, caches and arbitrates.
const ABBREVIATIONS = /(?:\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e)|(?:\b[A-Za-z]\.)+[A-Za-z])\.$/i
const CLOSERS = /[”’"'」』）)\]】》]/
const MAX_SENTENCE_CODEPOINTS = 500
const NUMBER_CHARACTER = /[0-9０-９]/u

function splitsNumber(characters, index) {
  const left = characters[index - 1], right = characters[index]
  return (NUMBER_CHARACTER.test(left || '') && /[0-9０-９.,，．]/u.test(right || ''))
    || (/[.,，．]/u.test(left || '') && NUMBER_CHARACTER.test(right || ''))
}

function splitLongSentence(sentence) {
  if (sentence.length <= MAX_SENTENCE_CODEPOINTS) return [sentence]
  const characters = Array.from(sentence)
  const parts = []
  let start = 0
  while (characters.length - start > MAX_SENTENCE_CODEPOINTS) {
    const limit = start + MAX_SENTENCE_CODEPOINTS
    const minimum = start + Math.floor(MAX_SENTENCE_CODEPOINTS / 2)
    let end = limit
    let separatorFound = false
    for (let boundary = limit; boundary >= minimum; boundary--) {
      if (/[，,、\s]/u.test(characters[boundary - 1]) && !splitsNumber(characters, boundary)) {
        end = boundary
        separatorFound = true
        break
      }
    }
    if (!separatorFound) {
      while (end > minimum && splitsNumber(characters, end)) end--
      if (splitsNumber(characters, end)) end = limit
    }
    const part = characters.slice(start, end).join('').trim()
    if (part) parts.push(part)
    start = end
  }
  const tail = characters.slice(start).join('').trim()
  if (tail) parts.push(tail)
  return parts
}

export function splitSentences(text, { splitOnSemicolons = true } = {}) {
  const value = String(text || '').trim()
  if (!value) return []
  const sentences = []
  let start = 0
  for (let index = 0; index < value.length; index++) {
    const char = value[index]
    if (!'。！？!?.'.includes(char) && !(splitOnSemicolons && '；;'.includes(char))) continue
    if (char === '.') {
      if (/\d/.test(value[index - 1] || '') && /\d/.test(value[index + 1] || '')) continue
      if (/[A-Za-z0-9]/.test(value[index + 1] || '')) continue
      if (ABBREVIATIONS.test(value.slice(start, index + 1))) continue
      if (/\b[A-Z]\.$/.test(value.slice(start, index + 1))) continue
    }
    while (index + 1 < value.length && '。！？!?…'.includes(value[index + 1])) index++
    while (index + 1 < value.length && value[index + 1] === '.' && char === '.') index++
    while (index + 1 < value.length && CLOSERS.test(value[index + 1])) index++
    const sentence = value.slice(start, index + 1).trim()
    if (sentence) sentences.push(sentence)
    start = index + 1
  }
  const tail = value.slice(start).trim()
  if (tail) sentences.push(tail)
  return sentences.flatMap(splitLongSentence)
}

// The old app keys a sentence by seven explicit voice fields, not by a
// database revision. Map the stored profile onto the same seven slots so an
// edit of voice, endpoint, cluster, resource, speed, volume or sample rate
// invalidates exactly as it does there.
export function voiceKeyFields(profile, speed, sampleRate = 16000) {
  const options = profile?.connection_options ?? {}
  return {
    voiceType: profile?.voice ?? '',
    resourceId: options.ttsResourceId ?? '',
    cluster: options.ttsCluster ?? '',
    speedRatio: speed ?? 0,
    volumeRatio: options.ttsVolume ?? 0,
    sampleRate,
    url: options.endpoint ?? options.url ?? '',
  }
}

export function sentenceKey({ text, profile, speed, tenantId = '', roomId = '' }) {
  const voice = voiceKeyFields(profile, speed)
  return createHash('sha256').update(JSON.stringify({
    tenantId, roomId,
    text,
    voice: ['voiceType', 'resourceId', 'cluster', 'speedRatio', 'volumeRatio', 'sampleRate', 'url']
      .map(key => [key, voice[key]]),
    format: 'pcm16k',
  })).digest('hex')
}

export function createSentenceAudioCache({ maxBytes = 128 * 1024 * 1024 } = {}) {
  const entries = new Map()
  let bytes = 0
  const stats = { hits: 0, misses: 0, evicted: 0 }

  function grab(entry) {
    entries.delete(entry.key)
    entries.set(entry.key, entry)
    entry.refs += 1
    let released = false
    return { pcm: entry.pcm, release: () => { if (!released) { released = true; entry.refs -= 1 } } }
  }

  function acquire(key) {
    const entry = entries.get(key)
    if (!entry) { stats.misses += 1; return null }
    stats.hits += 1
    return grab(entry)
  }

  function insert(key, pcm) {
    if (!pcm?.length) return null
    const existing = entries.get(key)
    if (existing) return grab(existing)
    if (pcm.length > maxBytes) return null
    for (const [oldKey, old] of entries) {
      if (bytes + pcm.length <= maxBytes) break
      if (old.refs) continue
      entries.delete(oldKey)
      bytes -= old.pcm.length
      stats.evicted += 1
    }
    if (bytes + pcm.length > maxBytes) return null
    const entry = { key, pcm, refs: 0 }
    entries.set(key, entry)
    bytes += pcm.length
    return grab(entry)
  }

  return { acquire, insert, stats: () => ({ ...stats, entries: entries.size, bytes, maxBytes }), clear: () => { entries.clear(); bytes = 0 } }
}

/** Split an assembled buffer back into one unit per sentence. Boundaries are
 * already in milliseconds at 16 kHz mono s16, so the cut is sample-exact. */
export function slicePcmBySentences(pcm, sentenceEndMs) {
  if (!Buffer.isBuffer(pcm) || !Array.isArray(sentenceEndMs) || !sentenceEndMs.length) return null
  const units = []
  let start = 0
  for (const endMs of sentenceEndMs) {
    const stop = Math.min(pcm.length, Math.round(endMs * BYTES_PER_MS))
    if (stop <= start) continue
    units.push(pcm.subarray(start, stop))
    start = stop
  }
  if (start < pcm.length) units.push(pcm.subarray(start))
  return units.length ? units : null
}

/** Assemble one delivery buffer from sentence units.
 *
 * `synthesizeSentence(text)` resolves `{ pcm }` — already decoded, 16 kHz mono
 * signed 16-bit — and is only called for a cache miss. */
export async function assembleSentences({ text, profile, speed, tenantId, roomId, cache, synthesizeSentence, signal }) {
  const sentences = splitSentences(text)
  if (!sentences.length) throw new Error('SENTENCE_AUDIO_EMPTY')
  const buffers = []
  let samples = 0
  const sentenceEndMs = []
  let synthesized = 0
  for (const sentence of sentences) {
    signal?.throwIfAborted()
    const key = sentenceKey({ text: sentence, profile, speed, tenantId, roomId })
    let pcm = null
    const cached = cache?.acquire(key)
    if (cached) { pcm = cached.pcm; cached.release() }
    else {
      const produced = await synthesizeSentence(sentence)
      pcm = produced?.pcm
      if (!pcm?.length) throw new Error('SENTENCE_AUDIO_EMPTY')
      synthesized += 1
      cache?.insert(key, pcm)?.release()
    }
    buffers.push(pcm)
    // Whole samples only: a partial sample would shift every later boundary.
    samples += Math.floor(pcm.length / BYTES_PER_SAMPLE)
    sentenceEndMs.push(Math.round(samples / (SAMPLE_RATE / 1000)))
  }
  return {
    pcm: Buffer.concat(buffers),
    sentenceEndMs,
    sentences,
    synthesized,
    durationMs: Math.round(samples / (SAMPLE_RATE / 1000)),
  }
}

export const SENTENCE_AUDIO_FORMAT = Object.freeze({ sampleRate: SAMPLE_RATE, bytesPerMs: BYTES_PER_MS, bytesPerSample: BYTES_PER_SAMPLE })
