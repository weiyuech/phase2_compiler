import { createHash } from 'node:crypto'

/**
 * Prepared-audio cache for the segments we synthesise ourselves.
 *
 * The old app caches per sentence; we synthesise a whole segment in one call, so
 * the unit here is the segment. What is deliberately copied from the old app:
 *
 * - the key carries a voice snapshot, so editing the voice, the endpoint or the
 *   speed invalidates instead of serving stale audio;
 * - the budget is in bytes, not entries, and eviction only touches entries no
 *   playback currently holds (the old app's `refs`);
 * - an entry larger than the whole budget is refused rather than clearing the
 *   cache to make room.
 *
 * It is process-local on purpose: this is the layer that removes a synthesis
 * round-trip between two segments, and losing it on restart costs time, not
 * correctness. Durable storage already exists for the stationary round.
 */
export function preparedAudioKey({ text, profile, speed, source, tenantId = '', roomId = '' }) {
  // The stored voice profile carries a revision that moves on every edit, so the
  // whole snapshot is part of the key: a change of voice, endpoint or credential
  // can never be served from an older entry.
  return createHash('sha256').update(JSON.stringify({
    tenantId, roomId, text, source, speed,
    voice: profile ? [profile.revision, profile.voice, profile.connection_options] : null,
    format: 'mp3',
  })).digest('hex')
}

export function createPreparedAudioCache({ maxBytes = 64 * 1024 * 1024, now = Date.now } = {}) {
  const entries = new Map()
  let bytes = 0
  let hits = 0
  let misses = 0

  function grab(entry) {
    entries.delete(entry.key)
    entries.set(entry.key, entry)
    entry.refs += 1
    let released = false
    return {
      bytes: entry.bytes,
      sentenceEndMs: entry.sentenceEndMs,
      metadata: entry.metadata,
      durationMs: entry.durationMs,
      release: () => { if (!released) { released = true; entry.refs -= 1 } },
    }
  }

  function acquire(key) {
    const entry = entries.get(key)
    if (!entry) { misses += 1; return null }
    hits += 1
    return grab(entry)
  }

  function insert(key, { bytes: buffer, sentenceEndMs, durationMs, metadata }) {
    if (!buffer?.length) return null
    if (buffer.length > maxBytes) return null
    const existing = entries.get(key)
    if (existing) return grab(existing)
    for (const [oldKey, old] of entries) {
      if (bytes + buffer.length <= maxBytes) break
      if (old.refs) continue
      entries.delete(oldKey)
      bytes -= old.bytes.length
    }
    if (bytes + buffer.length > maxBytes) return null
    const entry = { key, bytes: buffer, sentenceEndMs, durationMs, metadata, refs: 0, at: now() }
    entries.set(key, entry)
    bytes += buffer.length
    return grab(entry)
  }

  function stats() {
    return { entries: entries.size, bytes, maxBytes, hits, misses }
  }

  function clear() { entries.clear(); bytes = 0 }

  return { acquire, insert, stats, clear }
}

/** One cache per process; the preparation path owns it. */
export const preparedAudioCache = createPreparedAudioCache()
