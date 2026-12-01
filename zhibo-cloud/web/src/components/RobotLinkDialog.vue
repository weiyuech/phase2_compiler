<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { api } from '../api.js'
import Dialog from './Dialog.vue'

const props = defineProps({ room: Object, tenantId: String })
const emit = defineEmits(['close', 'changed'])

const base = computed(() => `/admin/customers/${encodeURIComponent(props.tenantId)}`
  + `/sets/${encodeURIComponent(props.room?.id || '')}/legacy/robot-link`)
const form = reactive({ url: '' })
const saved = ref('')
const status = reactive({ configured: false, online: false, heartbeatFresh: false, state: 'UNKNOWN',
  mapName: null, mapStatus: null, battery: null, pathName: null, goalId: null, goalStatus: null,
  objectStatus: null, heartbeatAgeMs: null })
const loading = ref(true)
const busy = ref('')
const error = ref('')
const notice = ref('')
const result = ref(null)
let timer

const dirty = computed(() => form.url.trim() !== saved.value)
const tone = computed(() => {
  if (status.online && status.heartbeatFresh) return 'good'
  if (status.configured) return 'warn'
  return 'idle'
})
const label = computed(() => {
  if (!status.configured) return '未配置机器人连接'
  if (status.online && status.heartbeatFresh) return '已连接 · 心跳正常'
  if (status.online) return '已连接 · 等待心跳'
  return '已保存 · 机器人离线'
})
const hint = computed(() => {
  if (!status.configured) return '填写机器人或有人客户端监听的地址，保存后后台会自动连接。'
  if (status.online && status.heartbeatFresh) return '机器人正在上报心跳，定点、巡游、弹幕都可以出声。'
  if (status.online) return '通道已建立，但还没有收到心跳。请确认机器人已上电并在运行。'
  return '地址已保存，但连接没有建立。请确认机器人在线、地址和端口正确。'
})
const cells = computed(() => [
  { label: '机器人状态', value: status.state || '—' },
  { label: '地图', value: status.mapName || '—' },
  { label: '地图状态', value: status.mapStatus || '—' },
  { label: '电量', value: status.battery === null || status.battery === undefined ? '—' : `${status.battery}%` },
  { label: '心跳', value: status.heartbeatAgeMs === null || status.heartbeatAgeMs === undefined
    ? '—' : `${Math.max(0, Math.round(status.heartbeatAgeMs))} 毫秒前` },
  { label: '当前路径', value: status.pathName || '—' },
  { label: '目标点', value: status.goalId === null || status.goalId === undefined || status.goalId === '' ? '—' : String(status.goalId) },
  { label: '对准', value: status.objectStatus || '—' },
])

function apply(data, { force = false } = {}) {
  const url = typeof data?.url === 'string' ? data.url : ''
  if (force || !dirty.value) form.url = url
  saved.value = url
  Object.assign(status, {
    configured: data?.configured === true,
    online: data?.online === true,
    heartbeatFresh: data?.heartbeatFresh === true,
    state: data?.state || 'UNKNOWN',
    mapName: data?.mapName || null,
    mapStatus: data?.mapStatus || null,
    battery: data?.battery ?? null,
    pathName: data?.pathName || null,
    goalId: data?.goalId ?? null,
    goalStatus: data?.goalStatus || null,
    objectStatus: data?.objectStatus || null,
    heartbeatAgeMs: data?.heartbeatAgeMs ?? null,
  })
}

async function refresh({ quiet = false } = {}) {
  if (!quiet) loading.value = true
  try {
    apply(await api(base.value), { force: !quiet })
    if (!quiet) error.value = ''
  } catch (failure) {
    if (!quiet) error.value = failure.message
  } finally {
    loading.value = false
  }
}

async function save() {
  if (busy.value || !form.url.trim()) return
  busy.value = 'save'; error.value = ''; notice.value = ''; result.value = null
  try {
    const data = await api(base.value, { method: 'PUT', body: { url: form.url.trim() } })
    if (data?.robot?.wsUrl) form.url = data.robot.wsUrl
    saved.value = form.url.trim()
    status.configured = true
    status.online = false
    status.heartbeatFresh = false
    status.state = 'UNKNOWN'
    notice.value = data?.synced === false
      ? '地址已保存，但连接没有立即生效，请稍后重试。'
      : '地址已保存，后台正在连接。'
    emit('changed')
    await refresh({ quiet: true })
  } catch (failure) { error.value = failure.message }
  finally { busy.value = '' }
}

async function test() {
  if (busy.value || dirty.value || !status.configured) return
  busy.value = 'test'; error.value = ''; notice.value = ''; result.value = null
  try {
    result.value = await api(`${base.value}/test`, { method: 'POST', body: {} })
    await refresh({ quiet: true })
  } catch (failure) { error.value = failure.message }
  finally { busy.value = '' }
}

async function clear() {
  if (busy.value) return
  busy.value = 'clear'; error.value = ''; notice.value = ''; result.value = null
  try {
    await api(base.value, { method: 'DELETE', body: {} })
    form.url = ''; saved.value = ''
    Object.assign(status, { configured: false, online: false, heartbeatFresh: false, state: 'UNKNOWN',
      mapName: null, mapStatus: null, battery: null, pathName: null, goalId: null, goalStatus: null,
      objectStatus: null, heartbeatAgeMs: null })
    notice.value = '地址已清除。'
    emit('changed')
  } catch (failure) { error.value = failure.message }
  finally { busy.value = '' }
}

onMounted(() => {
  void refresh()
  timer = window.setInterval(() => { if (!busy.value) void refresh({ quiet: true }) }, 10000)
})
onBeforeUnmount(() => window.clearInterval(timer))
</script>

<template>
  <Dialog title="机器人连接" :subtitle="`${room?.name || '直播间'} · 定点、巡游、弹幕共用`" @close="emit('close')">
    <div class="robot-link">
      <div class="robot-link-status">
        <span :class="['robot-link-dot', tone]" aria-hidden="true"></span>
        <strong>{{ loading && !status.configured ? '正在读取…' : label }}</strong>
        <button type="button" class="robot-link-refresh" :disabled="loading || Boolean(busy)" @click="refresh()">
          {{ loading ? '读取中' : '刷新' }}
        </button>
      </div>
      <p class="robot-link-hint">{{ hint }}</p>

      <label class="field robot-link-field">
        <span>机器人 WS 地址</span>
        <input v-model="form.url" type="text" maxlength="2048" autocomplete="off" spellcheck="false"
          placeholder="ws://host.docker.internal:8765" :disabled="Boolean(busy)" />
      </label>
      <p class="robot-link-note">沿用旧版 app 的连接方式；地址只对平台管理员可见。</p>

      <div class="robot-link-actions">
        <button type="button" class="button primary" :disabled="Boolean(busy) || !dirty || !form.url.trim()" @click="save">
          {{ busy === 'save' ? '正在保存…' : '保存地址' }}
        </button>
        <button type="button" class="button secondary" :disabled="Boolean(busy) || !status.configured || dirty" @click="test">
          {{ busy === 'test' ? '正在测试…' : '测试连接' }}
        </button>
        <button type="button" class="button subtle" :disabled="Boolean(busy) || !status.configured" @click="clear">
          {{ busy === 'clear' ? '正在清除…' : '清除' }}
        </button>
      </div>

      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
      <p v-else-if="notice" class="settings-notice" role="status">{{ notice }}</p>
      <div v-if="result" :class="['robot-link-result', result.ok ? 'good' : 'bad']" role="status">
        <strong>{{ result.ok ? '连接测试通过 · 机器人心跳正常' : '连接测试失败' }}</strong>
        <p v-if="result.reason">{{ result.reason }}</p>
        <p v-else-if="result.status?.mapName">地图 {{ result.status.mapName }} · 状态 {{ result.status.mapStatus || '未知' }}</p>
      </div>

      <div v-if="status.configured" class="robot-link-grid" aria-label="连接诊断">
        <div v-for="cell in cells" :key="cell.label" class="robot-link-cell">
          <span>{{ cell.label }}</span>
          <strong>{{ cell.value }}</strong>
        </div>
      </div>
    </div>
  </Dialog>
</template>

<style scoped>
.robot-link { display: grid; gap: 14px; min-width: 0; }
.robot-link-status { display: flex; align-items: center; gap: 9px; min-height: 46px; padding: 11px 14px; border-radius: 13px; background: #f5f5f7; }
.robot-link-dot { flex: none; width: 9px; height: 9px; border-radius: 50%; background: #86868b; }
.robot-link-dot.good { background: #34c759; }
.robot-link-dot.warn { background: #ff9f0a; }
.robot-link-status strong { min-width: 0; font-size: 14px; font-weight: 500; overflow-wrap: anywhere; }
.robot-link-refresh { margin-left: auto; flex: none; min-height: 34px; padding: 6px 10px; border-radius: 9px; background: #fff; color: #0071e3; font-size: 13px; }
.robot-link-hint, .robot-link-note { margin: 0; color: #6e6e73; font-size: 13px; line-height: 1.6; }
.robot-link-note { color: #86868b; font-size: 12px; }
.robot-link-field { margin: 0; }
.robot-link-field input { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 16px; }
.robot-link-actions { display: flex; gap: 10px; flex-wrap: wrap; }
.robot-link-actions .button { flex: 0 1 auto; }
.robot-link-result { display: grid; gap: 4px; padding: 12px 14px; border-radius: 12px; font-size: 14px; }
.robot-link-result.good { background: #eaf5ed; color: #35734a; }
.robot-link-result.bad { background: #fdeceb; color: #9a3b33; }
.robot-link-result p { font-size: 13px; line-height: 1.6; }
.robot-link-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
.robot-link-cell { display: grid; gap: 3px; padding: 10px 12px; border: 1px solid #ececf0; border-radius: 12px; background: #fff; }
.robot-link-cell span { color: #86868b; font-size: 12px; }
.robot-link-cell strong { font-size: 14px; font-weight: 500; overflow-wrap: anywhere; }
@media (max-width: 480px) {
  .robot-link-actions { flex-direction: column-reverse; }
  .robot-link-actions .button { width: 100%; }
  .robot-link-actions .button.subtle { width: auto; align-self: flex-start; color: #9a3b33; }
  .robot-link-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
