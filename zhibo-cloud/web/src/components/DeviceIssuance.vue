<script setup>
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { api } from '../api.js'
import Dialog from './Dialog.vue'

const props = defineProps({
  tenantId: { type: String, required: true },
  accountName: String,
  rooms: { type: Array, required: true },
  devices: { type: Array, required: true },
})
const emit = defineEmits(['issued'])
const mode = ref('')
const deviceId = ref('')
const deviceName = ref('')
const roomId = ref('')
const input = ref('')
const busy = ref(false)
const importing = ref(false)
const error = ref('')
const delivery = shallowRef([])
const confirmDiscard = ref(false)
const controller = new AbortController()
const freeRooms = computed(() => props.rooms.filter(room => !props.devices.some(device => device.roomId === room.id)))
const fullId = /^[A-F0-9]{12}$/

watch(freeRooms, rooms => {
  if (!busy.value && roomId.value && !rooms.some(room => room.id === roomId.value)) roomId.value = ''
})

const batch = computed(() => {
  const cells = input.value.trim().split(/[\s,，]+/u).filter(Boolean)
    .map(cell => cell.replace(/^"([^"]*)"$/, '$1').toUpperCase())
  if (['DEVICEID', 'DEVICE_ID', '设备编号', '完整设备编号'].includes(cells[0])) cells.shift()
  if (cells.length > 100) return { error: '每批最多签发 100 台，请拆分后提交。' }
  const codes = new Set()
  for (const [index, id] of cells.entries()) {
    if (!fullId.test(id)) return { error: `第 ${index + 1} 个编号格式有误，请输入 12 位十六进制完整编号。` }
    const shortCode = id.slice(-8)
    if (codes.has(shortCode)) return { error: `第 ${index + 1} 个编号与前面的设备短码重复，请核对。` }
    codes.add(shortCode)
  }
  return { ids: cells }
})

function start(kind) {
  mode.value = kind
  deviceId.value = ''
  deviceName.value = ''
  roomId.value = ''
  input.value = ''
  error.value = ''
}
function close() {
  if (busy.value || importing.value) return
  if (delivery.value.length) { confirmDiscard.value = true; return }
  mode.value = ''
}
function finish() {
  delivery.value = []
  confirmDiscard.value = false
  mode.value = ''
}
async function readFile(event) {
  const file = event.target.files?.[0]
  event.target.value = ''
  if (!file) return
  input.value = ''
  error.value = ''
  if (file.size > 64 * 1024) { error.value = '请导入 64 KB 以内的编号文件，每批最多 100 台。'; return }
  importing.value = true
  try {
    input.value = await file.text()
    if (!input.value.trim()) error.value = '文件为空，请选择含有设备编号的文件。'
  } catch { error.value = '文件读取失败，请重新选择，或直接粘贴编号。' }
  finally { importing.value = false }
}
async function issue() {
  if (busy.value || importing.value || delivery.value.length) return
  const single = mode.value === 'single'
  if (single ? !fullId.test(deviceId.value.trim().toUpperCase()) : !batch.value.ids?.length) return
  const body = single
    ? { deviceId: deviceId.value.trim().toUpperCase(), ...(deviceName.value.trim() && { name: deviceName.value.trim() }), ...(roomId.value && { roomId: roomId.value }) }
    : { devices: batch.value.ids.map(id => ({ deviceId: id })) }
  busy.value = true
  error.value = ''
  try {
    const path = `/admin/customers/${encodeURIComponent(props.tenantId)}/devices/issue`
    const result = await api(single ? path : path + '/batch', { method: 'POST', body, signal: controller.signal })
    delivery.value = single ? [result.device] : result.devices
    emit('issued')
  } catch (failure) {
    if (failure.name !== 'AbortError') error.value = failure.message
  } finally { busy.value = false }
}

function credential(device) {
  const { protocol, hostname, host } = window.location
  const localHttp = protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname)
  return {
    deviceId: device.deviceId, deviceCode: device.deviceCode, name: device.name,
    serverUrl: localHttp ? `ws://${host}/ws/livecast` : `wss://${host}/ws/robots/livecast`,
    protocolVersion: 1, token: device.token,
  }
}
function download(device) {
  const value = device ? credential(device) : { devices: delivery.value.map(credential) }
  const file = new Blob([JSON.stringify(value, null, 2) + '\n'], { type: 'application/json' })
  const url = URL.createObjectURL(file)
  const link = document.createElement('a')
  link.download = device ? `robot-${device.deviceId}.json` : `robots-${props.tenantId}-${Date.now()}.json`
  link.href = url
  try { link.click() } finally { setTimeout(() => URL.revokeObjectURL(url), 1000) }
}
function guardReload(event) {
  event.preventDefault()
  event.returnValue = ''
}
watch(() => busy.value || delivery.value.length > 0, protect => {
  if (protect) window.addEventListener('beforeunload', guardReload)
  else window.removeEventListener('beforeunload', guardReload)
})
onBeforeUnmount(() => { window.removeEventListener('beforeunload', guardReload); controller.abort(); delivery.value = [] })
</script>

<template>
  <div class="issue-toolbar">
    <div><h3>新设备签发</h3><p>为首次接入的机器人生成独立凭据。</p></div>
    <div class="issue-actions">
      <button type="button" class="button secondary" @click="start('batch')">批量签发</button>
      <button type="button" class="button primary" @click="start('single')">单台签发</button>
    </div>
  </div>
  <Dialog v-if="mode" :title="confirmDiscard ? '结束凭据交付？' : delivery.length ? '下载设备凭据' : mode === 'single' ? '单台设备签发' : '批量设备签发'" @close="close">
    <template v-if="confirmDiscard">
      <p class="helper">关闭后无法再次下载本次凭据。请确认您已保存所需的 JSON 文件。</p>
      <div class="dialog-actions"><button class="button secondary" @click="confirmDiscard = false">返回下载</button><button class="button primary" @click="finish">确认关闭</button></div>
    </template>
    <template v-else-if="delivery.length">
      <p class="helper" role="status">已为「{{ accountName }}」签发 {{ delivery.length }} 台设备。凭据仅在此处提供一次，请下载后私下交给对应的设备配置人员。</p>
      <div class="delivery-files">
        <div v-for="device in delivery" :key="device.deviceId" class="delivery-file">
          <div><strong>{{ device.deviceId }}</strong><small>{{ device.name }} · {{ rooms.find(room => room.id === device.roomId)?.name || '未关联直播间' }}</small></div>
          <button class="button secondary" :aria-label="'下载 ' + device.deviceId + ' 的 JSON'" @click="download(device)">下载 JSON</button>
        </div>
      </div>
      <div class="dialog-actions"><button class="button secondary" @click="close">完成</button><button v-if="mode === 'batch'" class="button primary" @click="download()">下载整批 JSON</button></div>
    </template>
    <form v-else @submit.prevent="issue">
      <p class="issue-target">归属账号 <strong>{{ accountName }}</strong></p>
      <template v-if="mode === 'single'">
        <label class="field"><span>设备完整编号</span><input v-model.trim="deviceId" autofocus autocomplete="off" spellcheck="false" maxlength="12" pattern="[a-fA-F0-9]{12}" placeholder="12 位十六进制编号" required :disabled="busy" /></label>
        <label class="field"><span>设备名称 <small>可选</small></span><input v-model="deviceName" maxlength="80" :disabled="busy" /></label>
        <label class="field"><span>关联直播间 <small>可选</small></span><select v-model="roomId" :disabled="busy"><option value="">暂不关联</option><option v-for="room in freeRooms" :key="room.id" :value="room.id">{{ room.name }}</option></select></label>
      </template>
      <template v-else>
        <label class="field"><span>设备完整编号</span><textarea v-model="input" rows="5" maxlength="65536" autocomplete="off" spellcheck="false" placeholder="每行一个 12 位编号，也可用逗号分隔" :disabled="busy || importing" required /></label>
        <label class="field"><span>从 TXT 或 CSV 文件导入</span><input type="file" accept=".txt,.csv,text/plain,text/csv" :disabled="busy || importing" @change="readFile" /></label>
        <p v-if="batch.error" class="form-error" role="alert">{{ batch.error }}</p>
        <p v-else class="helper">{{ batch.ids.length }} / 100 台 · 签发后可逐台关联直播间。</p>
      </template>
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
      <div class="dialog-actions">
        <button type="button" class="button secondary" :disabled="busy || importing" @click="close">取消</button>
        <button class="button primary" :disabled="busy || importing || (mode === 'single' ? !fullId.test(deviceId.toUpperCase()) : !batch.ids?.length)">{{ busy ? '正在签发…' : mode === 'single' ? '签发凭据' : '签发本批凭据' }}</button>
      </div>
    </form>
  </Dialog>
</template>

<style scoped>
.issue-toolbar,.delivery-file{display:flex;align-items:center;justify-content:space-between;gap:12px}
.issue-toolbar{flex-wrap:wrap;padding-bottom:20px;margin-bottom:20px;border-bottom:1px solid #eef0f3}
.issue-toolbar h3{font-size:16px;font-weight:620;color:#242b34;margin:0 0 6px}
.issue-toolbar p,.issue-target,.delivery-file small{font-size:13px;line-height:1.5;color:#66717f}
.issue-actions{display:flex;gap:8px}
.issue-target{margin-bottom:18px}
.issue-target strong{margin-left:6px;color:#242b34}
.delivery-files{margin-top:16px;max-height:40vh;overflow:auto}
.delivery-file{padding:10px 0;border-bottom:1px solid #eef0f3}
.delivery-file>div{min-width:0;overflow-wrap:anywhere}
.delivery-file small{display:block}
.delivery-file .button{flex-shrink:0}
</style>
