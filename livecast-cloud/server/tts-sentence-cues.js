// Provider contract: https://docs.volcengine.com/docs/doubao-voice/websocket-unidirectional-streaming-v3?lang=en
// 1.0 words use normalized spoken text; 2.0 subtitles use original text.
// startTime/endTime are seconds relative to the entire synthesis session.
// Never use audio-chunk arrival, text length ratios, or provider clause events
// alone to infer a sentence's time.
export const TTS_SUBTITLE_EVENT = 364
const ABBREVIATIONS = /(?:\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e)|(?:\b[A-Za-z]\.)+[A-Za-z])\.$/i
const CLOSERS = /[”’"'」』）)\]】》]/u
const normalized = text => text.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu, '')

// These are semantic boundaries only: unlike synthesis-unit splitting, there
// is no length limit and no fallback split at a comma or arbitrary character.
export function punctuationSentenceEnds(text) {
  const ends = []
  let start = 0
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (!'。！？!?；;.…'.includes(char)) continue
    if (char === '.') {
      if (/[0-9０-９]/u.test(text[index - 1] || '') && /[0-9０-９]/u.test(text[index + 1] || '')) continue
      if (/[A-Za-z0-9]/u.test(text[index + 1] || '')) continue
      if (ABBREVIATIONS.test(text.slice(start, index + 1)) || /\b[A-Z]\.$/.test(text.slice(start, index + 1))) continue
    }
    while (index + 1 < text.length && '。！？!?；;.…'.includes(text[index + 1])) index++
    while (index + 1 < text.length && CLOSERS.test(text[index + 1])) index++
    if (normalized(text.slice(start, index + 1))) ends.push(index + 1)
    start = index + 1
  }
  return ends
}

export function createSentenceCueCollector(resourceId, text) {
  const modern = /^seed-(?:tts|icl)-2\.0(?:-|$)/.test(resourceId)
  const legacy = /^seed-(?:tts|icl)-1\.0(?:-|$)/.test(resourceId)
  const audioParams = modern ? { enable_subtitle: true } : legacy ? { enable_timestamp: true } : {}
  const expectedEvent = modern ? TTS_SUBTITLE_EVENT : legacy ? 351 : null
  const segments = []
  let invalid = false, count = 0, characters = 0
  return {
    audioParams,
    collect(event, payload) {
      if (invalid || expectedEvent == null || event !== expectedEvent) return
      if (!payload || !Array.isArray(payload.words)) { invalid = true; return }
      if (!payload.words.length) return
      const words = []
      let previousEnd = -1
      for (const item of payload.words) {
        if (++count > 16000 || typeof item?.word !== 'string' || !item.word.length
          || (characters += item.word.length) > 32000
          || !Number.isFinite(item.startTime) || !Number.isFinite(item.endTime)
          || item.startTime < 0 || item.endTime <= item.startTime
          || item.startTime < previousEnd || item.endTime > 3600) {
          invalid = true; return
        }
        words.push({ word: item.word, start: item.startTime, end: item.endTime })
        previousEnd = item.endTime
      }
      segments.push(words)
    },
    finish(removedLeadingMs = 0) {
      if (invalid || !segments.length || !Number.isFinite(removedLeadingMs) || removedLeadingMs < 0) return []
      // Subtitle recognition can complete after later audio has arrived, so
      // order by provider time, never by delivery time.
      const words = segments.slice().sort((a, b) => a[0].start - b[0].start).flat()
      let previousEnd = -1, content = ''
      const timedEnds = new Map()
      for (const item of words) {
        if (item.start < previousEnd) return []
        previousEnd = item.end
        const token = normalized(item.word)
        content += token
        if (token) timedEnds.set(content.length, item.end * 1000)
      }
      // A missing/duplicate subtitle or ambiguous legacy text normalization
      // disables cues instead of putting an insertion inside a spoken word.
      if (!content || content !== normalized(text)) return []
      const result = []
      for (const end of punctuationSentenceEnds(text)) {
        const time = timedEnds.get(normalized(text.slice(0, end)).length)
        if (time === undefined) continue // token straddles a sentence boundary
        const adjusted = Math.round(time - removedLeadingMs)
        if (adjusted > 0 && adjusted > (result.at(-1) ?? 0)) result.push(adjusted)
      }
      return result
    },
  }
}
