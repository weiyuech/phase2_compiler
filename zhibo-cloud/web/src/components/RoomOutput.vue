<script setup>
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { api } from '../api.js'
import BrowserAudioHost from './BrowserAudioHost.vue'
import FluidSpeedSlider from './FluidSpeedSlider.vue'

const props = defineProps({ room: Object, tenantId: String })
const emit = defineEmits(['state'])
const target = ref('robot')
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const host = ref(null)
const browserReady = ref(false)
const speed = ref(100)
const speedSaving = ref(false)
const speedNote = ref('80–120% · 下一轮生效')
let speedNoteTimer, saveTimer, saveQueued = false
const base = computed(() => props.tenantId
  ? `/admin/customers/${encodeURIComponent(props.tenantId)}/sets/${encodeURIComponent(props.room.id)}`
  : `/rooms/${encodeURIComponent(props.room.id)}`)
const link = reactive({ configured: false, online: false, heartbeatFresh: false, battery: null })
const linkLabel = computed(() => {
  if (!link.configured) return '未配置机器人连接'
  if (link.online && link.heartbeatFresh) return link.battery === null ? '已连接' : `已连接 · 电量 ${link.battery}%`
  if (link.online) return '已连接 · 等待心跳'
  return '离线 · 无法出声'
})
const linkTone = computed(() => {
  if (!link.configured) return 'idle'
  if (link.online && link.heartbeatFresh) return 'good'
  if (link.online) return 'warn'
  return 'bad'
})
let generation = 0
let timer, linkTimer
async function loadLink() {
  if (!props.room) return
  const scope = base.value
  try {
    const data = await api(scope + '/legacy/robot-link')
    if (scope !== base.value) return
    Object.assign(link, { configured: data?.configured === true, online: data?.online === true,
      heartbeatFresh: data?.heartbeatFresh === true, battery: data?.battery ?? null })
  } catch {}
}
function publish() { emit('state', { target: target.value, browserReady: browserReady.value }) }
async function load() {
  const e = ++generation
  target.value = 'robot'; browserReady.value = false; error.value = ''
  speed.value = 100; speedNote.value = '80–120% · 下一轮生效'
  publish()
  if (!props.room) return
  loading.value = true
  void loadLink()
  try {
    const result = await api(base.value + '/output')
    if (e !== generation) return
    target.value = result.target === 'browser' ? 'browser' : 'robot'
    if (Number.isInteger(result.speechSpeed)) speed.value = result.speechSpeed
    publish()
  } catch (failure) { if (e === generation && failure.name !== 'AbortError') error.value = failure.message }
  finally { if (e === generation) loading.value = false }
}
watch(() => `${props.tenantId || ''}/${props.room?.id || ''}`, load, { immediate: true })
watch(() => `${props.tenantId || ''}/${props.room?.id || ''}`, () => {
  clearInterval(timer); clearInterval(linkTimer)
  if (props.room) linkTimer = setInterval(() => { if (document.visibilityState === 'visible') void loadLink() }, 20000)
  if (!props.room) return
  const scope = base.value
  timer = setInterval(async () => {
    if (document.visibilityState !== 'visible' || busy.value || loading.value) return
    try {
      const result = await api(scope + '/output')
      if (scope !== base.value || busy.value) return
      if (!speedSaving.value && Number.isInteger(result.speechSpeed)) speed.value = result.speechSpeed
      if (!['robot', 'browser'].includes(result.target) || result.target === target.value) return
      target.value = result.target
      browserReady.value = false
      publish()
    } catch {}
  }, 5000)
}, { immediate: true })
onBeforeUnmount(() => { clearInterval(timer); clearInterval(linkTimer); clearTimeout(speedNoteTimer); clearTimeout(saveTimer) })
function hostState(value) { browserReady.value = value.ready === true; publish() }
// Holding an arrow key or dragging produces many changes; save once the value
// settles, and queue one follow-up if a save was already in flight.
function saveSpeed() {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => { void commitSpeed() }, 350)
}
async function commitSpeed() {
  if (!props.room) return
  if (speedSaving.value) { saveQueued = true; return }
  const value = Number(speed.value)
  if (!Number.isInteger(value) || value < 80 || value > 120) return
  speedSaving.value = true; speedNote.value = '正在保存…'; clearTimeout(speedNoteTimer)
  try {
    const result = await api(base.value + '/speech-speed', { method: 'PUT', body: { speechSpeed: value } })
    if (Number.isInteger(result.speechSpeed)) speed.value = result.speechSpeed
    speedNote.value = '已保存，下一轮生效'
    speedNoteTimer = setTimeout(() => { speedNote.value = '80–120% · 下一轮生效' }, 2600)
  } catch (failure) {
    speedNote.value = failure.name === 'AbortError' ? '80–120% · 下一轮生效' : (failure.message || '语速未能保存。')
  } finally {
    speedSaving.value = false
    if (saveQueued) { saveQueued = false; void commitSpeed() }
  }
}
async function choose(next) {
  if (!props.room || busy.value || loading.value || next === target.value) return
  busy.value = true; error.value = ''
  try {
    if (target.value === 'browser') await host.value?.release()
    const result = await api(base.value + '/output', { method: 'PUT', body: { target: next } })
    target.value = result.target
    browserReady.value = false
    publish()
  } catch (failure) { error.value = failure.message || '播报位置未能切换。' }
  finally { busy.value = false }
}
</script>

<template>
  <section class="panel room-output" aria-label="播报位置">
    <div class="room-output-heading"><div><span class="eyebrow">本直播间</span><h2>播报位置</h2><p>切换位置会停止当前播报。</p></div><span class="soft-label">{{loading?'正在读取…':target==='browser'?'当前设备':'机器人'}}</span></div>
    <div class="room-output-options" role="group" aria-label="选择播报位置">
      <button type="button" :class="['room-output-option',{selected:target==='robot'}]" :aria-pressed="target==='robot'" :disabled="busy||loading" @click="choose('robot')"><strong>机器人</strong><small>默认 · 由设备出声</small></button>
      <button type="button" :class="['room-output-option',{selected:target==='browser'}]" :aria-pressed="target==='browser'" :disabled="busy||loading" @click="choose('browser')"><strong>当前设备</strong><small>保持网页打开</small></button>
    </div>
    <p :class="['room-output-link',linkTone,{dim:target!=='robot'}]" role="status"><span aria-hidden="true"></span>机器人 {{ linkLabel }}</p>
    <div class="room-output-speed" :class="{saving:speedSaving}">
      <div class="room-output-speed-head">
        <span>语速 <strong>{{speed}}%</strong></span>
        <span class="room-output-speed-note" role="status">{{speedNote}}</span>
      </div>
      <FluidSpeedSlider :model-value="speed" :min="80" :max="120" :step="5" label="讲解语速"
        :disabled="busy||loading||speedSaving"
        @update:model-value="speed = $event" @change="saveSpeed" />
    </div>
    <BrowserAudioHost v-if="target==='browser'&&room" ref="host" :key="`${tenantId||'own'}/${room.id}`" :room="room" :tenant-id="tenantId" @state="hostState" />
    <p v-if="error" class="form-error" role="alert">{{error}}</p>
  </section>
</template>
