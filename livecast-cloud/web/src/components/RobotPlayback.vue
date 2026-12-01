<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { api } from '../api.js'

const props = defineProps({ room: Object, tenantId: String, outputTarget: { type: String, default: 'robot' }, browserReady: Boolean, canEnable: { type: Boolean, default: true }, enableNote: { type: String, default: '请先保存修改' } })
const emit = defineEmits(['state'])
const state = ref(null)
const busy = ref(false)
const action = ref('')
const error = ref('')
let timer, epoch = 0

const enabled = computed(() => state.value?.stationaryEnabled === true)
const switchText = computed(() => busy.value ? action.value === 'stop' ? '正在关闭…' : '正在检查并启动…' : enabled.value ? '定点播报已开启' : '定点播报已关闭')
const device = computed(() => state.value?.device)
const browser = computed(() => props.outputTarget === 'browser')
const base = () => props.tenantId
  ? `/admin/customers/${encodeURIComponent(props.tenantId)}/sets/${encodeURIComponent(props.room.id)}`
  : `/rooms/${encodeURIComponent(props.room.id)}`
const playback = computed(() => state.value?.playback || { status: 'idle' })
const failureText = computed(() => {
  if (!enabled.value && state.value?.lastStop?.error && state.value.lastStop.detail) return state.value.lastStop.detail
  if (playback.value.status !== 'failed') return ''
  if (playback.value.detail) return playback.value.detail
  if (playback.value.source !== 'stationary') return '上一轮讲解未完成，请重试'
  if (playback.value.failureStage === 'prepare_audio') return '讲解音频准备失败，定点播报已停止。可重新开启。'
  if (playback.value.failureStage === 'dispatch') return browser.value
    ? '讲解音频未能发送到此设备，请点击“在此设备播放”后重新开启。'
    : '讲解音频未能发送给机器人，请检查设备连接后重新开启。'
  return '讲解播放失败，定点播报已停止。可重新开启。'
})
const publishState = () => emit('state', { enabled: enabled.value, archiveWarning: state.value?.stationary?.archiveWarning || null,
  preparing: (busy.value && action.value === 'start') || (enabled.value && ['preparing', 'dispatching', 'dispatched'].includes(playback.value.status)) })
const statusText = computed(() => {
  if (playback.value.status === 'unknown') return '设备连接中断，播报已停止'
  if (!enabled.value) return browser.value
    ? (props.browserReady ? '准备就绪后可开启' : '请先点击“在此设备播放”')
    : (device.value?.online ? '准备就绪后可开启' : '请先绑定并连接机器人')
  const insertion = state.value?.nativeInsertion
  if (insertion?.status === 'playing') return '弹幕回复中，回复结束后从原位置继续讲解'
  if (insertion?.status === 'cancelling') return '正在结束弹幕回复，等待机器人确认'
  if (insertion) return '讲解继续中，弹幕就绪后将在句末回复'
  if (playback.value.source === 'barrage') return '弹幕回复中，定点稍后继续'
  return ({ preparing: '正在准备讲解', dispatching: browser.value?'正在发送到此设备':'正在发送给机器人', dispatched: browser.value?'等待此设备播放':'等待机器人播放',
    playing: browser.value?'此设备正在播报':'机器人正在播报', completed: '准备下一轮讲解', failed: '讲解未完成',
    unknown: '设备连接中断', idle: '正在准备讲解' })[playback.value.status] || '定点讲解已开启'
})

async function refresh(current = epoch) {
  if (!props.room?.id) return
  try {
    const result = await api(base() + '/playback')
    if (current === epoch) {
      state.value = result
      publishState()
    }
  } catch (failure) {
    if (current === epoch && failure.name !== 'AbortError') error.value = failure.message
  }
}

watch(() => props.room?.id, id => {
  epoch++
  clearInterval(timer)
  state.value = null
  emit('state', { enabled: false, preparing: false })
  error.value = ''
  busy.value = false
  if (!id) return
  const current = epoch
  refresh(current)
  timer = setInterval(() => { if (document.visibilityState === 'visible') refresh(current) }, 4000)
}, { immediate: true })
onBeforeUnmount(() => { epoch++; clearInterval(timer) })

async function switchPlayback() {
  if (busy.value || !props.room?.id || (!enabled.value && (!props.canEnable || (browser.value && !props.browserReady)))) return
  const current = epoch
  action.value = enabled.value ? 'stop' : 'start'
  busy.value = true
  publishState()
  error.value = ''
  try {
    await api(base() + `/playback${enabled.value ? '/stop' : ''}`,
      { method: 'POST', body: enabled.value ? { source: 'stationary' } : { source: 'stationary', loop: true } })
    await refresh(current)
  } catch (failure) {
    if (current === epoch && failure.name !== 'AbortError') error.value = failure.message
  } finally {
    if (current === epoch) {
      busy.value = false; action.value = ''
      publishState()
    }
  }
}
</script>

<template>
  <div class="feature-control" aria-label="定点播报运行状态">
    <button class="feature-toggle" type="button" role="switch" :aria-checked="enabled"
      :aria-label="enabled ? '关闭定点播报' : '开启定点播报'" :disabled="busy || (!enabled && (!canEnable || (browser && !browserReady)))" @click="switchPlayback">
      <span class="feature-toggle-label">{{switchText}}</span>
      <span class="feature-toggle-track" :class="{active:enabled,pending:busy}"><span/></span>
    </button>
    <small v-if="error || failureText" class="form-error feature-control-error" role="alert">{{error || failureText}}</small>
    <small v-else-if="!canEnable&&!enabled" class="feature-control-note">{{enableNote}}</small>
    <small v-else class="feature-control-note">{{statusText}}</small>
  </div>
</template>
