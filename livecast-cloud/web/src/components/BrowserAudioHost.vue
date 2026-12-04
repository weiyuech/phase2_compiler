<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { api } from '../api.js'
import { nextSentenceEnd, boundaryReached } from '../browser-sentence-boundary.js'
import { createVoice, disposeVoice, fadeIn, fadeOut, scheduleEnding } from '../browser-audio-voice.js'

const props = defineProps({ room: Object, tenantId: String })
const emit = defineEmits(['state'])
const claimId = ref('')
const claimedBase = ref('')
const busy = ref(false)
const error = ref('')
const nowPlaying = ref(false)
const ready = computed(() => Boolean(claimId.value))
const base = () => props.tenantId
  ? `/admin/customers/${encodeURIComponent(props.tenantId)}/sets/${encodeURIComponent(props.room.id)}`
  : `/rooms/${encodeURIComponent(props.room.id)}`

let generation = 0
let current = null
let audioContext = null
let releasing = null
let insertion = null
let desiredCommand = null
const paused = new Map()
const completed = new Set()
const publish = () => emit('state', { ready: ready.value, playing: nowPlaying.value })
function remember(id) {
  completed.add(id)
  if (completed.size > 100) completed.delete(completed.values().next().value)
}
function position(item) {
  const value = Math.max(item?.playedMs || 0, Number.isFinite(item?.audio.currentTime) ? Math.floor(item.audio.currentTime * 1000) : 0)
  return Math.min(value, Number.isSafeInteger(item?.durationMs) ? item.durationMs : 86400000)
}
function dispose(item) {
  item.playedMs = position(item)
  disposeVoice(item)
  if (item.objectUrl) { URL.revokeObjectURL(item.objectUrl); item.objectUrl = null }
}
async function stopLocal(connection) {
  cancelInsertion()
  desiredCommand = null
  const items = [...paused.values()]
  if (current) items.push(current)
  current = null
  paused.clear()
  nowPlaying.value = false
  publish()
  await Promise.all(items.map(async item => {
    await fadeOut(item)
    item.audio.pause()
    const playedMs = position(item)
    if (!item.terminalReported && connection.id && connection.scope) {
      item.terminalReported = true
      try {
        await api(connection.scope + '/browser/ack', { method: 'POST', body: {
          claimId: connection.id, streamId: item.id, type: 'finished', reason: 'stopped', playedMs,
        } })
      } catch { /* Release remains best effort after final metering. */ }
    }
    dispose(item)
  }))
}
async function acknowledge(streamId, type, reason, item, extra = {}) {
  if (item && type === 'finished') {
    if (item.terminalReported) return
    item.terminalReported = true
  }
  const playedMs = item ? position(item) : 0
  if (!claimId.value || !claimedBase.value) return
  const e = generation
  try {
    return await api(claimedBase.value + '/browser/ack', { method: 'POST', body: {
      claimId: claimId.value, streamId, type, playedMs, ...extra, ...(reason ? { reason } : {}),
    } })
  } catch (failure) {
    if (e !== generation) return
    error.value = '声音连接中断，请重新点击“在此设备播放”。'
    await release()
  }
}
function mediaUrl(value) {
  try {
    const url = new URL(value)
    const local = ['127.0.0.1', 'localhost'].includes(window.location.hostname)
    return url.origin === window.location.origin && (url.protocol === 'https:' || (local && url.protocol === 'http:')) ? url.href : null
  } catch { return null }
}
function cancelInsertion() {
  const pending = insertion
  insertion = null
  if (!pending) return
  clearInterval(pending.timer)
  pending.controller.abort()
  if (pending.voice) dispose(pending.voice)
}
function syncInsertion(command, e) {
  if (!command) {
    // The pause acknowledgement clears the arm before the play command is
    // dispatched. Preserve its already downloaded media across that gap.
    if (insertion && (!insertion.committing || desiredCommand?.type === 'stop_audio')) cancelInsertion()
    return
  }
  if (insertion?.id === command.id) return
  cancelInsertion()
  if (current?.id !== command.target_stream_id || !current.sentenceEndMs?.length) return
  const url = mediaUrl(command.url)
  if (!url) return
  const item = current
  const pending = { ...command, url, controller: new AbortController(), voice: null, ready: false, committing: false }
  insertion = pending
  void (async () => {
    try {
      const response = await fetch(url, { credentials: 'same-origin', signal: pending.controller.signal })
      if (!response.ok) throw new Error('PRELOAD_FAILED')
      const blob = await response.blob()
      if (insertion !== pending || e !== generation) return
      const objectUrl = URL.createObjectURL(blob)
      pending.voice = { ...createVoice(objectUrl, audioContext), objectUrl }
      const audio = pending.voice.audio
      await new Promise((resolve, reject) => {
        const finish = error => {
          clearTimeout(timer)
          audio.removeEventListener('canplaythrough', loaded)
          audio.removeEventListener('error', failed)
          pending.controller.signal.removeEventListener('abort', aborted)
          error ? reject(error) : resolve()
        }
        const loaded = () => finish()
        const failed = () => finish(new Error('PRELOAD_FAILED'))
        const aborted = () => finish(new Error('PRELOAD_CANCELLED'))
        const timer = setTimeout(failed, 15000)
        audio.addEventListener('canplaythrough', loaded, { once: true })
        audio.addEventListener('error', failed, { once: true })
        pending.controller.signal.addEventListener('abort', aborted, { once: true })
        if (audio.readyState >= 4) loaded()
        else audio.load()
      })
      if (insertion !== pending || e !== generation || current !== item) return
      pending.ready = true
      pending.cue = nextSentenceEnd(item.sentenceEndMs, position(item), item.durationMs)
      pending.timer = setInterval(() => {
        if (insertion !== pending || e !== generation || current !== item || item.audio.paused || item.audio.ended) return
        const playedMs = position(item)
        // Budget exhaustion always wins over a boundary, including between
        // the local budget timer's ticks.
        if (Number.isSafeInteger(item.maxPlayedMs) && playedMs >= item.maxPlayedMs) return
        if (pending.cue === null || playedMs < pending.cue) return
        if (!boundaryReached(pending.cue, playedMs)) {
          pending.cue = nextSentenceEnd(item.sentenceEndMs, playedMs, item.durationMs)
          return
        }
        clearInterval(pending.timer)
        pending.committing = true
        item.audio.pause()
        item.playedMs = position(item)
        paused.set(item.id, item)
        current = null
        nowPlaying.value = false
        publish()
        void acknowledge(item.id, 'paused', undefined, item, { insertionId: pending.id }).then(async result => {
          if (e !== generation || result?.status === 'paused') return
          // Cancellation/stop may have won the server queue after local pause.
          // Resume only if the latest desired command still owns this track.
          if (result?.resume === true && paused.get(item.id) === item && !current && desiredCommand?.type === 'play_audio' && desiredCommand.stream_id === item.id) {
            cancelInsertion()
            await playCommand({ ...desiredCommand, resume: true }, e)
          } else if (paused.get(item.id) === item && result?.resume !== true) {
            await stopCommand({ stream_id: item.id }, e)
          }
        })
      }, 10)
    } catch {
      if (insertion !== pending || e !== generation) return
      cancelInsertion()
      // Download failure leaves the narration untouched.
      await acknowledge(item.id, 'insertion_failed', undefined, item, { insertionId: pending.id })
    }
  })()
}
async function playCommand(command, e) {
  if (typeof command.stream_id !== 'string') return
  const resuming = command.resume === true
  let item = paused.get(command.stream_id)
  if (current?.id === command.stream_id || completed.has(command.stream_id) || Boolean(item) !== resuming) return
  const url = resuming ? item.url : mediaUrl(command.url)
  if (!url) { error.value = '音频地址无效，播报已停止。'; await acknowledge(command.stream_id, 'finished', 'failed'); return }
  if (current) {
    const previous = current
    current = null
    await fadeOut(previous)
    dispose(previous)
    if (e !== generation) return
    nowPlaying.value = false
    publish()
    remember(previous.id)
    await acknowledge(previous.id, 'finished', 'stopped', previous)
    if (e !== generation) return
  }
  if (resuming) {
    paused.delete(item.id)
    if (item.audio.ended) {
      dispose(item)
      remember(item.id)
      await acknowledge(item.id, 'finished', 'completed', item)
      return
    }
    if (item.gain && item.gain.context.state !== 'running') {
      const position = item.audio.currentTime
      dispose(item)
      item = { ...item, url, ...createVoice(url, null) }
      item.audio.currentTime = position
    }
  } else {
    const prepared = insertion?.ready && insertion.url === url ? insertion.voice : null
    if (prepared) insertion.voice = null
    cancelInsertion()
    item = { id: command.stream_id, url, durationMs: command.duration_ms, maxPlayedMs: command.max_played_ms,
      sentenceEndMs: command.sentence_end_ms || [], ...(prepared || createVoice(url, audioContext)) }
  }
  const audio = item.audio
  current = item
  audio.onplaying = () => {
    if (current !== item) return
    fadeIn(item)
    nowPlaying.value = true
    publish()
    item.started = true
    void acknowledge(item.id, 'started', undefined, item)
  }
  audio.ontimeupdate = () => {
    if (current === item && nowPlaying.value) scheduleEnding(item)
  }
  audio.onended = () => {
    if (current !== item) return
    dispose(item)
    current = null; nowPlaying.value = false; remember(item.id); publish()
    void acknowledge(item.id, 'finished', 'completed', item)
  }
  audio.onerror = () => {
    if (current !== item) return
    dispose(item)
    current = null; nowPlaying.value = false; remember(item.id); publish()
    error.value = '音频未能播放，请检查浏览器声音。'
    void acknowledge(item.id, 'finished', 'failed', item)
  }
  try { await audio.play() }
  catch {
    if (current !== item) return
    dispose(item)
    current = null; nowPlaying.value = false; remember(item.id); publish()
    error.value = resuming ? '浏览器未能继续播放，请重新点击“在此设备播放”。' : '浏览器阻止了声音，请重新点击“在此设备播放”。'
    await acknowledge(item.id, 'finished', 'failed', item)
  }
}
async function stopCommand(command, e) {
  const id = command.stream_id
  if (insertion && (!id || insertion.target_stream_id === id || insertion.committing)) cancelInsertion()
  if (id && completed.has(id)) return
  if (current && (!id || current.id === id)) {
    const item = current
    current = null
    await fadeOut(item)
    dispose(item)
    if (e !== generation) return
    nowPlaying.value = false; remember(item.id); publish()
    await acknowledge(item.id, 'finished', 'stopped', item)
    if (e !== generation) return
  }
  for (const [streamId, item] of paused) {
    if (id && streamId !== id) continue
    dispose(item); paused.delete(streamId); remember(streamId)
    await acknowledge(streamId, 'finished', 'stopped', item)
    if (e !== generation) return
  }
}
async function poll(e) {
  let afterRevision
  while (e === generation && claimId.value) {
    try {
      const result = await api(claimedBase.value + '/browser/poll', { method: 'POST', body: { claimId: claimId.value, afterRevision } })
      if (e !== generation) return
      afterRevision = result.revision
      desiredCommand = result.command
      syncInsertion(result.pendingInsertion, e)
      for (const id of result.cancelPausedStreamIds || []) {
        await stopCommand({ stream_id: id }, e)
        if (e !== generation) return
      }
      if (result.command?.type === 'play_audio') await playCommand(result.command, e)
      else if (result.command?.type === 'stop_audio') await stopCommand(result.command, e)
      // During a rolling upgrade, an older server still returns immediate snapshots.
      if (afterRevision === undefined) await new Promise(resolve => setTimeout(resolve, 700))
    } catch {
      if (e !== generation) return
      error.value = '声音连接中断，请重新点击“在此设备播放”。'
      await release()
      return
    }
  }
}
async function claim() {
  if (busy.value || ready.value || !props.room) return
  busy.value = true; error.value = ''
  const e = generation
  const scope = base()
  try {
    const Context = window.AudioContext || window.webkitAudioContext
    if (Context) {
      try {
        audioContext ||= new Context()
        // Start the unlock inside the click. A suspended context can leave
        // resume() pending until the browser receives another user gesture.
        void audioContext.resume().catch(() => {})
        const source = audioContext.createBufferSource()
        source.buffer = audioContext.createBuffer(1, 1, 22050)
        source.connect(audioContext.destination)
        source.onended = () => source.disconnect()
        source.start()
      } catch { /* Native media playback also works without Web Audio. */ }
    }
    const result = await api(scope + '/browser/claim', { method: 'POST', body: {} })
    if (e !== generation) {
      if (result.claimId) await api(scope + '/browser/release', { method: 'POST', body: { claimId: result.claimId } })
      return
    }
    claimId.value = result.claimId
    if (!claimId.value) throw new Error('未取得声音连接')
    claimedBase.value = scope
    publish()
    void poll(++generation)
  } catch (failure) {
    if (e !== generation) return
    error.value = failure.status === 409 ? '这间直播间已有设备接管声音。' : (failure.message || '接管未完成，请重试。')
  } finally { busy.value = false }
}
async function release() {
  if (releasing) return releasing
  const id = claimId.value
  const scope = claimedBase.value
  generation++
  claimId.value = ''
  claimedBase.value = ''
  releasing = (async () => {
    await stopLocal({ id, scope })
    if (id && scope) {
      try { await api(scope + '/browser/release', { method: 'POST', body: { claimId: id } }) } catch {}
    }
  })()
  try { await releasing } finally { releasing = null }
}
// Media position excludes pauses and buffering; the cap is checked locally so
// network round trips and the ten-second accounting cadence cannot extend it.
const budgetTimer = setInterval(() => {
  const item = current
  if (!item?.started || item.audio.paused || !Number.isSafeInteger(item.maxPlayedMs)) return
  if (position(item) >= item.maxPlayedMs && item.maxPlayedMs < (item.durationMs ?? Infinity)) {
    cancelInsertion()
    item.audio.pause()
    error.value = '余额不足，播报已停止，请充值后继续。'
    void stopCommand({ stream_id: item.id }, generation)
  }
}, 50)
const progressTimer = setInterval(() => {
  for (const item of [...paused.values(), ...(current ? [current] : [])]) {
    if (item.started && !item.terminalReported) void acknowledge(item.id, 'progress', undefined, item)
  }
}, 10000)
watch(() => `${props.tenantId || ''}/${props.room?.id || ''}`, () => { void release(); error.value = '' })
onBeforeUnmount(() => { clearInterval(budgetTimer); clearInterval(progressTimer); void release().finally(() => audioContext?.close().catch(() => {})) })
defineExpose({ release })
</script>

<template>
  <div class="browser-audio-host" aria-label="当前设备声音">
    <div class="browser-audio-status"><span :class="['browser-audio-dot', { active: ready, playing: nowPlaying }]"></span><div><strong>{{nowPlaying?'此设备正在播报':ready?'声音从此设备播出':'此设备尚未开启声音'}}</strong><p>{{ready?'保持页面打开，声音只在此处播放。':'点击“在此设备播放”，再开启播报。'}}</p></div></div>
    <button type="button" class="button secondary" :disabled="busy" @click="ready?release():claim()">{{busy?'正在连接…':ready?'结束接管':'在此设备播放'}}</button>
    <p v-if="error" class="form-error" role="alert">{{error}}</p>
  </div>
</template>
