const edgeSeconds = 0.015

export function createVoice(url, context) {
  let audio = new Audio(url)
  let gain, source
  if (context?.state === 'running' && context.createMediaElementSource && context.createGain) {
    try {
      gain = context.createGain()
      gain.gain.value = 0
      gain.connect(context.destination)
      source = context.createMediaElementSource(audio)
      source.connect(gain)
    } catch {
      gain?.disconnect()
      if (source) {
        // Creating the source permanently redirects this element into Web Audio.
        source.disconnect()
        audio.removeAttribute('src')
        audio.load()
        audio = new Audio(url)
      }
      gain = source = null
    }
  }
  audio.preload = 'auto'
  return { audio, gain, source }
}

export function fadeIn(voice) {
  const { audio, gain } = voice
  if (!gain) return
  const now = gain.context.currentTime
  const remaining = (audio.duration - audio.currentTime) / audio.playbackRate
  const edge = Number.isFinite(remaining) ? Math.min(edgeSeconds, Math.max(0, remaining) / 2) : edgeSeconds
  gain.gain.cancelScheduledValues(now)
  gain.gain.setValueAtTime(0, now)
  gain.gain.linearRampToValueAtTime(1, now + edge)
  voice.endScheduled = false
  scheduleEnding(voice)
}

export function scheduleEnding(voice) {
  const { audio, gain } = voice
  if (!gain || voice.endScheduled || audio.paused || audio.ended) return
  const remaining = (audio.duration - audio.currentTime) / audio.playbackRate
  // Schedule close to the end so playback stalls and the media clock cannot
  // move a long track's fade away from its last samples.
  if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 1) return
  const end = gain.context.currentTime + remaining
  const edge = Math.min(edgeSeconds, remaining / 2)
  gain.gain.setValueAtTime(1, end - edge)
  gain.gain.linearRampToValueAtTime(0, end)
  voice.endScheduled = true
}

export async function fadeOut({ audio, gain }) {
  if (!gain || gain.context.state !== 'running' || audio.paused || audio.ended) return
  const now = gain.context.currentTime
  const level = gain.gain.value
  gain.gain.cancelScheduledValues(now)
  gain.gain.setValueAtTime(level, now)
  gain.gain.linearRampToValueAtTime(0, now + edgeSeconds)
  await new Promise(resolve => setTimeout(resolve, edgeSeconds * 1000))
}

export function disposeVoice({ audio, source, gain }) {
  audio.onplaying = audio.onended = audio.onerror = audio.ontimeupdate = null
  audio.pause()
  source?.disconnect()
  gain?.disconnect()
  audio.removeAttribute('src')
  audio.load()
}
