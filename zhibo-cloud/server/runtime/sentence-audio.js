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

/** Split on sentence-final punctuation and blank lines, keeping the marks.
 * Fragments shorter than four characters are merged forward: a lone "好。" is a
 * poor synthesis unit and produces a clipped, unnatural utterance. */
export function splitSentences(text) {
  const source = String(text ?? '').replace(/\r\n/g, '\n').trim()
  if (!source) return []
  const parts = source
    .split(/(?<=[。！？!?…；;])|\n{2,}/u)
    .map(part => part.replace(/\n+$/u, '').trim())
    .filter(Boolean)
  const sentences = []
  for (const part of parts) {
    const previous = sentences[sentences.length - 1]
    if (previous !== undefined && (previous.length < 4 || part.length < 4)) {
      sentences[sentences.length - 1] = previous + part
    } else {
      sentences.push(part)
    }
  }
  return sentences
}

export function sentenceKey({ text, profile, speed }) {
  return createHash('sha256').update(JSON.stringify({
    text, speed,
    voice: profile ? [profile.revision, profile.voice, profile.connection_options] : null,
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
export async function assembleSentences({ text, profile, speed, cache, synthesizeSentence, signal }) {
  const sentences = splitSentences(text)
  if (!sentences.length) throw new Error('SENTENCE_AUDIO_EMPTY')
  const buffers = []
  let samples = 0
  const sentenceEndMs = []
  let synthesized = 0
  for (const sentence of sentences) {
    signal?.throwIfAborted()
    const key = sentenceKey({ text: sentence, profile, speed })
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
