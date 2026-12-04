// Only exact, provider-aligned punctuation cues can interrupt a whole MP3.
// Never estimate sentence positions from text length or wall-clock time.
export function nextSentenceEnd(cues, positionMs, durationMs = Infinity) {
  if (!Array.isArray(cues)) return null
  return cues.find(ms => Number.isSafeInteger(ms) && ms > positionMs + 40 && ms < durationMs) ?? null
}

export function boundaryReached(cueMs, positionMs) {
  if (!Number.isSafeInteger(cueMs) || positionMs < cueMs) return false
  // Background tabs can miss a deadline. Skip it instead of interrupting the
  // following sentence after the browser becomes runnable again.
  return positionMs - cueMs <= 60
}
