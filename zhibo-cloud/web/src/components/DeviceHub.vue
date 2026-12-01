<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api } from '../api.js'
import Dialog from './Dialog.vue'
import DeviceIssuance from './DeviceIssuance.vue'
import Icon from './Icon.vue'

const props = defineProps({
  rooms: { type: Array, default: () => [] },
  platformAdmin: Boolean,
  tenantId: String,
  accountTenantId: String,
  accountName: String,
})
const emit = defineEmits(['create-room'])
const devices = ref([])
const vendorSource = ref('')
const loading = ref(true)
const busy = ref(false)
const readError = ref('')
const error = ref('')
const notice = ref('')
const code = ref('')
const lookupResult = ref(null)
const lookupError = ref('')
const lookingUp = ref(false)
let lookupVersion = 0
watch(code, () => {
  lookupVersion++
  lookupResult.value = null
  lookupError.value = ''
  lookingUp.value = false
}, { flush: 'sync' })
const roomId = ref('')
const dialog = ref(null)
const controller = new AbortController()
let timer, requestId = 0

const base = props.tenantId ? `/admin/customers/${encodeURIComponent(props.tenantId)}` : ''
const bindingPath = id => `${base}/${base ? 'sets' : 'rooms'}/${encodeURIComponent(id)}/device`
const identifier = device => device.deviceId || device.deviceCode
const roomName = id => props.rooms.find(room => room.id === id)?.name || '已关联直播间'
const sourceMessage = computed(() => {
  if (vendorSource.value === 'unavailable') return '厂家设备状态暂不可用，请稍后刷新。'
  if (vendorSource.value === 'disabled') return '厂家设备状态源尚未启用。'
  return ''
})

function presence(device) {
  if (device.matchStatus === 'ambiguous') return '短码有歧义'
  if (device.matchStatus === 'conflict') return '归属待核实'
  if (device.matchStatus === 'pending') return '待识别'
  if (device.matchStatus !== 'matched') return '状态未知'
  if (readError.value || (device.source === 'vendor' && vendorSource.value !== 'available')) return '状态不可用'
  if (device.online === true) return '在线'
  if (device.online === false) return '已识别 · 离线'
  return '已识别 · 状态未知'
}
const onlineCount = computed(() => devices.value.filter(device => presence(device) === '在线').length)
const boundCount = computed(() => devices.value.filter(device => device.roomId).length)

async function load({ quiet = false } = {}) {
  const current = ++requestId
  if (!quiet) loading.value = true
  try {
    const result = await api(`${base}/devices`, { signal: controller.signal })
    if (current !== requestId) return
    devices.value = result.devices || []
    vendorSource.value = result.vendorSource
    readError.value = ''
  } catch (failure) {
    if (current === requestId && failure.name !== 'AbortError') readError.value = failure.message
  } finally {
    if (current === requestId) loading.value = false
  }
}

watch(() => props.rooms.map(room => room.id), ids => {
  if (!ids.includes(roomId.value)) roomId.value = ids[0] || ''
}, { immediate: true })

const lookupMessage = computed(() => {
  const result = lookupResult.value
  if (!result) return ''
  if (result.matchStatus === 'ambiguous') return '该短码对应多台设备，请用完整编号核对。'
  if (result.source !== 'native' && result.vendorSource !== 'available') return '厂家状态源不可用，暂时无法核对编号。'
  if (result.matchStatus === 'pending') return '尚未识别到这个编号。可先选择直播间并保存关联。'
  const status = result.online === true ? '在线' : result.online === false ? '离线' : '在线状态未知'
  return `已识别 ${result.deviceId || result.deviceCode} · ${status}`
})

async function lookup() {
  const normalized = code.value.trim().toUpperCase()
  if (!normalized || lookingUp.value) return
  const version = ++lookupVersion
  lookingUp.value = true
  lookupResult.value = null
  lookupError.value = ''
  try {
    const result = await api('/admin/devices/lookup', {
      method: 'POST', body: { deviceCode: normalized }, signal: controller.signal,
    })
    if (version === lookupVersion) lookupResult.value = result
  } catch (failure) {
    if (version === lookupVersion && failure.name !== 'AbortError') lookupError.value = failure.message
  } finally {
    if (version === lookupVersion) lookingUp.value = false
  }
}

async function bind(value, targetRoomId, rebind = false) {
  if (!value || !targetRoomId || busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  const normalized = value.trim().toUpperCase()
  const body = normalized.startsWith('LC-') ? { deviceCode: normalized } : { deviceId: normalized }
  try {
    const result = await api(bindingPath(targetRoomId), {
      method: 'PUT', body: { ...body, ...(rebind ? { rebind: true } : {}) }, signal: controller.signal,
    })
    dialog.value = null
    code.value = ''
    notice.value = result.device?.matchStatus === 'pending'
      ? '编号已保存。识别到这台设备后，将更新连接状态。' : '设备与直播间的关联已保存。'
    await load({ quiet: true })
  } catch (failure) {
    if (failure.name !== 'AbortError') error.value = failure.message
  } finally { busy.value = false }
}

function requestBinding() {
  const value = code.value.trim().toUpperCase()
  const device = devices.value.find(item => identifier(item) === value || item.deviceCode === value)
  const occupied = devices.value.some(item => item.roomId === roomId.value && item !== device)
  if (occupied || (device?.roomId && device.roomId !== roomId.value)) {
    dialog.value = { value, targetRoomId: roomId.value }
    error.value = ''
  } else bind(value, roomId.value)
}

function requestMove(device) {
  dialog.value = { device, value: identifier(device), targetRoomId: device.roomId || props.rooms[0]?.id || '' }
  error.value = ''
}

async function unbind(device) {
  if (!device.roomId || busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await api(bindingPath(device.roomId), { method: 'DELETE', body: {}, signal: controller.signal })
    dialog.value = null
    notice.value = '设备已与直播间解除关联。'
    await load({ quiet: true })
  } catch (failure) { if (failure.name !== 'AbortError') error.value = failure.message }
  finally { busy.value = false }
}

onMounted(() => {
  load()
  timer = setInterval(() => { if (document.visibilityState === 'visible' && !busy.value && !dialog.value) load({ quiet: true }) }, 15000)
})
onBeforeUnmount(() => { ++requestId; clearInterval(timer); controller.abort() })
</script>

<template>
  <section class="section-block device-hub" aria-label="已连接设备">
    <div class="section-title device-hub-title">
      <div><h2>已连接设备</h2><p>每个直播间可关联一台机器人。</p></div>
      <span v-if="sourceMessage && !loading && !readError" class="device-online-count"><strong>{{ onlineCount }}</strong> 台已确认在线 · 厂家状态未知</span>
      <span v-else class="device-online-count"><strong>{{ loading || readError ? '—' : onlineCount }}</strong> 台在线</span>
    </div>
    <div class="device-hub-panel">
      <DeviceIssuance v-if="platformAdmin && (tenantId || accountTenantId)" :key="tenantId || accountTenantId"
        :tenant-id="tenantId || accountTenantId" :account-name="accountName"
        :rooms="rooms" :devices="devices" @issued="load({ quiet: true })" />
      <form v-if="platformAdmin" class="device-hub-bind" @submit.prevent="requestBinding">
        <div><h3>关联已有机器人</h3><p>已接入的机器人可使用原编号关联直播间，继续使用板内凭据。</p></div>
        <label class="field"><span>完整编号或设备码</span><input v-model="code" type="text" :disabled="busy" autocomplete="off" spellcheck="false" maxlength="12" placeholder="12 位编号或 LC-XXXX-XXXX" required /></label>
        <label class="field"><span>直播间</span><select v-model="roomId" :disabled="busy || !rooms.length" required><option v-if="!rooms.length" value="">请先新建直播间</option><option v-for="room in rooms" :key="room.id" :value="room.id">{{ room.name }}</option></select></label>
        <div class="device-bind-actions">
          <button type="button" class="button secondary" :disabled="busy || lookingUp || !code.trim()" @click="lookup">{{ lookingUp ? '正在核对…' : '核对编号' }}</button>
          <button v-if="rooms.length" class="button primary" :disabled="busy || !code.trim() || !roomId">{{ busy ? '正在保存…' : '关联设备' }}</button>
        <button v-else type="button" class="button secondary" @click="emit('create-room')">新建直播间</button>
        </div>
        <p v-if="lookupError" class="form-error lookup-feedback" role="alert">{{ lookupError }}</p>
        <p v-else-if="lookupMessage" class="lookup-feedback" role="status">{{ lookupMessage }}</p>
      </form>
      <p v-if="error && !dialog" class="error-banner" role="alert">{{ error }}</p>
      <p v-if="notice" class="settings-notice" role="status">{{ notice }}</p>
      <div v-if="loading" class="inline-loading">正在读取设备…</div>
      <template v-else>
        <p v-if="readError" class="error-banner" role="alert">{{ readError }}</p>
        <p v-else-if="sourceMessage" class="device-hub-source" role="status">{{ sourceMessage }}</p>
        <div class="device-hub-summary"><span><strong>{{ boundCount }}</strong> 台已关联直播间</span><button class="text-button" :disabled="busy" @click="load()">刷新状态</button></div>
        <div v-if="devices.length" class="device-hub-list">
          <article v-for="device in devices" :key="device.source + '/' + identifier(device)" class="device-hub-item">
            <div class="device-hub-symbol"><Icon name="room" :size="23" /></div>
            <div class="device-hub-identity"><strong>{{ device.name || device.deviceCode || '机器人' }}</strong><span>{{ identifier(device) }} · {{ device.roomId ? roomName(device.roomId) : '未关联直播间' }}</span></div>
            <span :class="['device-presence', { online: presence(device) === '在线' }]">{{ presence(device) }}</span>
            <button class="button secondary" :disabled="busy || !rooms.length" @click="requestMove(device)">{{ device.roomId ? '调整直播间' : '关联直播间' }}</button>
          </article>
        </div>
        <p v-else-if="!readError" class="device-hub-empty">{{ platformAdmin ? '当前账号还没有关联设备。' : '当前账号还没有分配设备。请联系平台管理员分配机器人。' }}</p>
      </template>
    </div>
    <Dialog v-if="dialog" title="确认设备与直播间的关联" @close="!busy && (dialog = null)">
      <p>设备 {{ dialog.value }} 将关联所选直播间。保存后，设备和目标直播间原有的关联将被替换。</p>
      <label class="field"><span>直播间</span><select v-model="dialog.targetRoomId" :disabled="busy"><option v-for="room in rooms" :key="room.id" :value="room.id">{{ room.name }}</option></select></label>
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
      <div class="dialog-actions"><button class="button secondary" :disabled="busy" @click="dialog = null">取消</button><button v-if="dialog.device?.roomId" class="button subtle" :disabled="busy" @click="unbind(dialog.device)">解除关联</button><button class="button primary" :disabled="busy || !dialog.targetRoomId" @click="bind(dialog.value, dialog.targetRoomId, true)">{{ busy ? '正在保存…' : '保存关联' }}</button></div>
    </Dialog>
  </section>
</template>
