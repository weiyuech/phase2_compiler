<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { api } from '../api.js'
import Dialog from './Dialog.vue'
import Icon from './Icon.vue'
import LegacyAudioPicker from './LegacyAudioPicker.vue'

const props = defineProps({ room: Object, tenantId: String, platformAdmin: Boolean, scoped: Boolean })
const emit = defineEmits(['status', 'run'])

const segment = ref('routes')
const robots = ref([])
const points = ref([])
const routes = ref([])
const activeRun = ref(null)
const assets = ref([])
const loaded = ref(false)
const refreshing = ref(false)
const busy = ref('')
const error = ref('')
const notice = ref('')
const selectedRouteId = ref('')
const creatingRoute = ref(false)
const pointToAdd = ref('')
const pointDialog = ref(false)
const pointError = ref('')
let epoch = 0
let controller
let pollTimer

const adminScope = computed(() => Boolean(props.platformAdmin && props.scoped && props.tenantId))
const roomScope = computed(() => {
  if (!props.room) return ''
  return adminScope.value
    ? `/admin/customers/${encodeURIComponent(props.tenantId)}/sets/${encodeURIComponent(props.room.id)}`
    : `/rooms/${encodeURIComponent(props.room.id)}`
})
const legacyBase = computed(() => `${roomScope.value}/legacy`)

const routeForm = reactive({ id: '', robotId: '', name: '', repeatCount: 1, pointIds: [], version: undefined, status: 'draft', updatedAt: '' })
const routeSaved = ref('')
const pointForm = reactive({ id: '', name: '', body: '', playMode: 'tts', audioAssetIds: [], robotId: '', deviceId: '', mapName: '', pathName: '', goalId: '', goalObject: '', verified: false, verifiedAt: '', sourceHash: '' })
const transitForm = reactive({ enabled: false, text: '', route: 'tts', playbackMode: 'repeat-one', audioAssetIds: [] })
const transitSaved = ref('')

function routeFields(route = {}) {
  return {
    robotId: route.robotId || '',
    name: route.name || '',
    repeatCount: Math.max(1, Number(route.repeatCount) || 1),
    pointIds: Array.isArray(route.pointIds) ? [...route.pointIds] : [],
    version: route.version,
  }
}
function routeSnapshot() { return JSON.stringify(routeFields(routeForm)) }
function transitFields(value = {}) {
  return {
    enabled: value.enabled === true,
    text: typeof value.text === 'string' ? value.text : '',
    route: value.route === 'mp3' ? 'mp3' : 'tts',
    playbackMode: value.playbackMode === 'shuffle' ? 'shuffle' : 'repeat-one',
    audioAssetIds: Array.isArray(value.audioAssetIds) ? [...value.audioAssetIds] : [],
  }
}
function transitSnapshot() { return JSON.stringify(transitFields(transitForm)) }
const routeDirty = computed(() => routeSnapshot() !== routeSaved.value)
const transitDirty = computed(() => transitSnapshot() !== transitSaved.value)
const selectedRoute = computed(() => routes.value.find(route => route.id === selectedRouteId.value))
const selectedRobot = computed(() => robots.value.find(robot => robot.id === routeForm.robotId))
const routePoints = computed(() => routeForm.pointIds.map(id => points.value.find(point => point.id === id)).filter(Boolean))
const missingRoutePointCount = computed(() => routeForm.pointIds.length - routePoints.value.length)
const unverifiedRoutePoints = computed(() => routePoints.value.filter(point => !point.verified))
const availableRoutePoints = computed(() => points.value.filter(point => !routeForm.pointIds.includes(point.id)))
const pointHasSiteInfo = computed(() => Boolean(pointForm.robotId || pointForm.deviceId || pointForm.mapName || pointForm.pathName || pointForm.goalId || pointForm.goalObject || pointForm.sourceHash))
const routePublished = computed(() => String(routeForm.status).toLowerCase() === 'published')
const runStatus = computed(() => String(activeRun.value?.status || activeRun.value?.state || '').toLowerCase())
const hasActiveRun = computed(() => Boolean(activeRun.value) && !['stopped', 'stop', 'completed', 'complete', 'failed', 'cancelled', 'canceled', 'idle'].includes(runStatus.value))
const selectedActiveRun = computed(() => hasActiveRun.value && activeRun.value.routeId === routeForm.id ? activeRun.value : null)
const activeRouteName = computed(() => routes.value.find(route => route.id === activeRun.value?.routeId)?.name || activeRun.value?.routeName || '当前路线')
const currentPointName = computed(() => {
  const id = activeRun.value?.currentPointId || activeRun.value?.pointId || activeRun.value?.currentPoint?.id
  return points.value.find(point => point.id === id)?.name || activeRun.value?.currentPoint?.name || ''
})
const estimatedCompletion = computed(() => containsEstimated(activeRun.value))
const canStart = computed(() => Boolean(
  loaded.value && !busy.value && routeForm.id && routePublished.value && !routeDirty.value &&
  routeForm.pointIds.length && !missingRoutePointCount.value && !unverifiedRoutePoints.value.length &&
  selectedRobot.value?.online && !hasActiveRun.value
))
const startBlockReason = computed(() => {
  if (!routeForm.id) return '请先保存路线。'
  if (routeDirty.value) return '请先保存路线修改。'
  if (!routePublished.value) return '路线尚未发布，发布后才能开始。'
  if (!routeForm.pointIds.length) return '请先为路线添加点位。'
  if (missingRoutePointCount.value) return '路线包含已不存在的点位，请重新编辑。'
  if (unverifiedRoutePoints.value.length) return '仍有点位未核验，核验完成后才能开始。'
  if (!robots.value.length) return '需平台管理员先绑定机器人。'
  if (!selectedRobot.value) return '请选择路线使用的机器人。'
  if (hasActiveRun.value) return runStatus.value === 'unknown' ? '上次运行状态未知，请先停止记录并现场核对机器人。' : '这台机器人已有活动巡游，请先停止。'
  if (!selectedRobot.value.online) return '机器人当前离线，恢复在线后才能开始。'
  if (hasActiveRun.value) return `「${activeRouteName.value}」正在运行，请先停止。`
  return ''
})
const availabilityLabel = computed(() => {
  if (!props.room) return '选择直播间'
  if (!loaded.value) return error.value ? '暂不可用' : '读取中'
  if (hasActiveRun.value) return runStatus.value === 'paused' ? '巡游已暂停' : runStatus.value === 'unknown' ? '状态待确认' : '巡游中'
  if (!robots.value.length) return '待绑定机器人'
  if (routes.value.some(route => String(route.status).toLowerCase() === 'published')) return '可使用'
  if (routes.value.length || points.value.length) return '待发布路线'
  return '待配置'
})
const runStatusLabel = computed(() => ({
  running: '正在巡游', paused: '已暂停', unknown: '状态未知，请停止并现场核对', starting: '正在启动', stopping: '正在停止',
}[runStatus.value] || '运行状态待确认'))

function containsEstimated(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 5) return false
  if (value.completion_basis === 'estimated' || value.completionBasis === 'estimated') return true
  return Object.values(value).some(item => item && typeof item === 'object' && containsEstimated(item, depth + 1))
}
function formatDate(value) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(date)
}
function robotName(id) {
  const robot = robots.value.find(item => item.id === id)
  return robot ? `${robot.name || robot.deviceId || robot.id}${robot.online ? ' · 在线' : ' · 离线'}` : '未指定机器人'
}
function routeStatus(route) { return String(route.status).toLowerCase() === 'published' ? '已发布' : '未发布' }
function pointName(id) { return points.value.find(point => point.id === id)?.name || '未知点位' }

function fillRoute(route) {
  const fields = routeFields(route)
  Object.assign(routeForm, fields, {
    id: route?.id || '',
    status: route?.status || 'draft',
    updatedAt: route?.updatedAt || '',
  })
  selectedRouteId.value = route?.id || ''
  routeSaved.value = routeSnapshot()
  pointToAdd.value = ''
}
function acceptTransit(program) {
  Object.assign(transitForm, transitFields(program?.tourTransitSpeech))
  transitSaved.value = transitSnapshot()
}
function acceptLegacy(data) {
  robots.value = Array.isArray(data?.robots) ? data.robots : []
  points.value = Array.isArray(data?.points) ? data.points : []
  routes.value = Array.isArray(data?.routes) ? data.routes : []
  activeRun.value = data?.activeRun || null
  emit('run', activeRun.value)
  if (routeDirty.value) return
  if (creatingRoute.value) return
  const current = routes.value.find(route => route.id === selectedRouteId.value)
  const preferred = current || routes.value.find(route => route.id === activeRun.value?.routeId) || routes.value.find(route => String(route.status).toLowerCase() === 'published') || routes.value[0]
  if (preferred) fillRoute(preferred)
  else {
    creatingRoute.value = false
    fillRoute({ robotId: robots.value[0]?.id || '' })
  }
}

async function refresh({ background = false } = {}) {
  if (!props.room || !controller || refreshing.value) return
  if (background && (busy.value || document.visibilityState !== 'visible')) return
  const e = epoch
  const requestController = controller
  refreshing.value = true
  if (!background) error.value = ''
  try {
    const [data, library, programData] = await Promise.all([
      api(legacyBase.value, { signal: requestController.signal }),
      api(`${roomScope.value}/assets`, { signal: requestController.signal }),
      api(`${roomScope.value}/program`, { signal: requestController.signal }),
    ])
    if (e !== epoch) return
    acceptLegacy(data)
    assets.value = Array.isArray(library?.assets) ? library.assets : []
    if (!transitDirty.value) acceptTransit(programData?.program)
    loaded.value = true
  } catch (failure) {
    if (e === epoch && failure.name !== 'AbortError' && !background) error.value = failure.message
  } finally {
    if (e === epoch) refreshing.value = false
  }
}

function reset() {
  epoch += 1
  controller?.abort()
  controller = new AbortController()
  segment.value = 'routes'
  robots.value = []; points.value = []; routes.value = []; assets.value = []; activeRun.value = null
  emit('run', null)
  loaded.value = false; refreshing.value = false; busy.value = ''; error.value = ''; notice.value = ''
  selectedRouteId.value = ''; creatingRoute.value = false; pointDialog.value = false; pointError.value = ''
  routeSaved.value = ''; transitSaved.value = ''
  fillRoute({})
  Object.assign(transitForm, transitFields())
  transitSaved.value = transitSnapshot()
  if (props.room) void refresh()
}
watch(() => `${props.tenantId || ''}/${props.room?.id || ''}/${props.scoped ? 'scoped' : 'own'}`, reset, { immediate: true })
watch(availabilityLabel, value => emit('status', value), { immediate: true })

function confirmRouteDiscard() {
  return !routeDirty.value || window.confirm('当前路线有未保存的修改，是否放弃并继续？')
}
function selectRoute(route) {
  if (route.id === selectedRouteId.value || !confirmRouteDiscard()) return
  creatingRoute.value = false
  fillRoute(route)
  error.value = ''; notice.value = ''
}
function newRoute() {
  if (!confirmRouteDiscard()) return
  creatingRoute.value = true
  fillRoute({ robotId: robots.value[0]?.id || '', repeatCount: 1 })
  segment.value = 'routes'
  error.value = ''; notice.value = ''
}
function cancelNewRoute() {
  if (!confirmRouteDiscard()) return
  creatingRoute.value = false
  fillRoute(routes.value[0] || { robotId: robots.value[0]?.id || '' })
}
function addRoutePoint() {
  if (!pointToAdd.value || routeForm.pointIds.includes(pointToAdd.value)) return
  routeForm.pointIds.push(pointToAdd.value)
  pointToAdd.value = ''
}
function removeRoutePoint(index) { routeForm.pointIds.splice(index, 1) }
function moveRoutePoint(index, offset) {
  const next = index + offset
  if (next < 0 || next >= routeForm.pointIds.length) return
  const [id] = routeForm.pointIds.splice(index, 1)
  routeForm.pointIds.splice(next, 0, id)
}

async function saveRoute() {
  if (busy.value || !routeForm.name.trim() || Number(routeForm.repeatCount) < 1) return
  const e = epoch
  const id = routeForm.id
  const payload = {
    robotId: routeForm.robotId,
    name: routeForm.name.trim(),
    repeatCount: Math.trunc(Number(routeForm.repeatCount)),
    pointIds: [...routeForm.pointIds],
    ...(id ? { version: routeForm.version } : {}),
  }
  busy.value = 'route'; error.value = ''; notice.value = ''
  try {
    const result = await api(`${legacyBase.value}/routes${id ? `/${encodeURIComponent(id)}` : ''}`, {
      method: id ? 'PUT' : 'POST', body: payload, signal: controller.signal,
    })
    if (e !== epoch) return
    const savedId = result.route?.id || result.id || id
    creatingRoute.value = false
    selectedRouteId.value = savedId
    routeSaved.value = routeSnapshot()
    await refresh()
    if (e === epoch) notice.value = id ? '路线已保存。' : '路线已创建，发布前请确认点位与顺序。'
  } catch (failure) {
    if (e === epoch && failure.name !== 'AbortError') error.value = failure.message
  } finally {
    if (e === epoch) busy.value = ''
  }
}
async function publishRoute() {
  if (busy.value || !routeForm.id || routeDirty.value) return
  const e = epoch
  busy.value = 'publish'; error.value = ''; notice.value = ''
  try {
    await api(`${legacyBase.value}/routes/${encodeURIComponent(routeForm.id)}/publish`, {
      method: 'POST', body: { version: routeForm.version }, signal: controller.signal,
    })
    if (e !== epoch) return
    await refresh()
    if (e === epoch) notice.value = '路线资料已发布。发布不代表现场或物理运行已验收。'
  } catch (failure) {
    if (e === epoch && failure.name !== 'AbortError') error.value = failure.message
  } finally {
    if (e === epoch) busy.value = ''
  }
}
async function controlRoute(action) {
  if (busy.value || !routeForm.id || (action === 'start' && !canStart.value)) return
  const e = epoch
  busy.value = `control:${action}`; error.value = ''; notice.value = ''
  const messages = { start: '已请求开始巡游。', pause: '已请求暂停巡游。', resume: '已请求继续巡游。', stop: '已请求停止巡游。', skip: '已请求跳过当前点位。' }
  try {
    await api(`${legacyBase.value}/routes/${encodeURIComponent(routeForm.id)}/control`, {
      method: 'POST', body: { action }, signal: controller.signal,
    })
    if (e !== epoch) return
    await refresh()
    if (e === epoch) notice.value = messages[action]
  } catch (failure) {
    if (e === epoch && failure.name !== 'AbortError') error.value = failure.message
  } finally {
    if (e === epoch) busy.value = ''
  }
}

function openPoint(point = null) {
  pointError.value = ''
  Object.assign(pointForm, {
    id: point?.id || '', name: point?.name || '', body: point?.body || '',
    playMode: point?.playMode === 'mp3' ? 'mp3' : 'tts',
    audioAssetIds: Array.isArray(point?.audioAssetIds) ? [...point.audioAssetIds] : [],
    robotId: point?.robotId || '', deviceId: point?.deviceId || '', mapName: point?.mapName || '',
    pathName: point?.pathName || '', goalId: point?.goalId || '',
    goalObject: point?.goalObject == null ? '' : typeof point.goalObject === 'string' ? point.goalObject : JSON.stringify(point.goalObject),
    verified: point?.verified === true, verifiedAt: point?.verifiedAt || '', sourceHash: point?.sourceHash || '',
  })
  pointDialog.value = true
}
function closePoint() { if (!busy.value) pointDialog.value = false }
async function savePoint() {
  if (busy.value || !pointForm.name.trim()) return
  if (pointForm.playMode === 'tts' && !pointForm.body.trim()) { pointError.value = 'TTS 点位需要讲解正文。'; return }
  if (pointForm.playMode === 'mp3' && !pointForm.audioAssetIds.length) { pointError.value = '请至少选择一段 MP3，或改用 TTS。'; return }
  const e = epoch
  const id = pointForm.id
  const payload = {
    name: pointForm.name.trim(), body: pointForm.body, playMode: pointForm.playMode,
    audioAssetIds: [...pointForm.audioAssetIds],
  }
  if (adminScope.value) Object.assign(payload, {
    robotId: pointForm.robotId, mapName: pointForm.mapName, pathName: pointForm.pathName,
    goalId: pointForm.goalId, goalObject: pointForm.goalObject,
  })
  busy.value = 'point'; pointError.value = ''; error.value = ''; notice.value = ''
  try {
    await api(`${legacyBase.value}/points${id ? `/${encodeURIComponent(id)}` : ''}`, {
      method: id ? 'PATCH' : 'POST', body: payload, signal: controller.signal,
    })
    if (e !== epoch) return
    pointDialog.value = false
    await refresh()
    if (e === epoch) notice.value = id ? '点位已保存。' : '点位已创建。'
  } catch (failure) {
    if (e === epoch && failure.name !== 'AbortError') pointError.value = failure.message
  } finally {
    if (e === epoch) busy.value = ''
  }
}
async function verifyPoint() {
  if (!adminScope.value || !pointForm.id || pointForm.verified || busy.value) return
  const e = epoch
  busy.value = 'verify'; pointError.value = ''
  try {
    await api(`${legacyBase.value}/points/${encodeURIComponent(pointForm.id)}/verify`, {
      method: 'POST', body: { verified: true }, signal: controller.signal,
    })
    if (e !== epoch) return
    pointForm.verified = true
    pointDialog.value = false
    await refresh()
    if (e === epoch) notice.value = '点位资料已核验。核验不代表物理运行已验收。'
  } catch (failure) {
    if (e === epoch && failure.name !== 'AbortError') pointError.value = failure.message
  } finally {
    if (e === epoch) busy.value = ''
  }
}

async function saveTransit() {
  if (busy.value || !transitDirty.value) return
  if (transitForm.enabled && transitForm.route === 'mp3' && !transitForm.audioAssetIds.length) { error.value = '启用过渡 MP3 时，至少需要选择一段音频。'; return }
  if (transitForm.enabled && transitForm.route === 'tts' && !transitForm.text.trim()) { error.value = '启用过渡 TTS 时，请填写过渡讲解文字。'; return }
  const e = epoch
  busy.value = 'transit'; error.value = ''; notice.value = ''
  try {
    const latest = await api(`${roomScope.value}/program`, { signal: controller.signal })
    if (e !== epoch) return
    const result = await api(`${roomScope.value}/program`, {
      method: 'PUT',
      body: { revision: latest.program.revision, tourTransitSpeech: transitFields(transitForm) },
      signal: controller.signal,
    })
    if (e !== epoch) return
    acceptTransit(result.program)
    notice.value = '过渡播放方式已保存，定点配置未改动。'
  } catch (failure) {
    if (e === epoch && failure.name !== 'AbortError') error.value = failure.message
  } finally {
    if (e === epoch) busy.value = ''
  }
}

function visibilityChanged() {
  if (document.visibilityState === 'visible') void refresh({ background: true })
}
onMounted(() => {
  pollTimer = window.setInterval(() => void refresh({ background: true }), 15000)
  document.addEventListener('visibilitychange', visibilityChanged)
})
onBeforeUnmount(() => {
  epoch += 1
  controller?.abort()
  window.clearInterval(pollTimer)
  document.removeEventListener('visibilitychange', visibilityChanged)
})
</script>

<template>
  <section class="panel legacy-tour" aria-label="老机器巡游">
    <div class="legacy-tour-heading">
      <div><span class="eyebrow">LEGACY TOUR</span><h2>老机器巡游</h2><p>先安排路线，再准备点位与过渡语音。</p></div>
      <button type="button" class="button secondary" :disabled="refreshing || Boolean(busy)" @click="refresh()">{{ refreshing ? '正在刷新…' : '刷新状态' }}</button>
    </div>

    <div class="legacy-segments" role="tablist" aria-label="巡游设置">
      <button id="legacy-routes-tab" type="button" role="tab" :aria-selected="segment === 'routes'" aria-controls="legacy-routes-panel" :class="{ active: segment === 'routes' }" @click="segment = 'routes'">路线</button>
      <button id="legacy-points-tab" type="button" role="tab" :aria-selected="segment === 'points'" aria-controls="legacy-points-panel" :class="{ active: segment === 'points' }" @click="segment = 'points'">点位</button>
      <button id="legacy-transit-tab" type="button" role="tab" :aria-selected="segment === 'transit'" aria-controls="legacy-transit-panel" :class="{ active: segment === 'transit' }" @click="segment = 'transit'">过渡</button>
    </div>

    <p v-if="error" class="form-error" role="alert">{{ error }} <button type="button" class="text-button" :disabled="refreshing" @click="refresh()">重新读取</button></p>
    <p v-if="notice" class="settings-notice" role="status">{{ notice }}</p>
    <div v-if="!loaded && !error" class="inline-loading" role="status">正在读取巡游资料…</div>

    <template v-if="loaded">
      <div v-if="!robots.length" class="legacy-robot-empty" role="note">
        <Icon name="robot" :size="24" />
        <div><strong>还没有可用的机器人</strong><p>需平台管理员先为直播间绑定老机器。绑定前可准备内容，但不能开始巡游。</p></div>
      </div>
      <p v-if="estimatedCompletion" class="legacy-estimated" role="status">预计完成，未获硬件回执</p>

      <section v-if="segment === 'routes'" id="legacy-routes-panel" class="legacy-tab-panel" role="tabpanel" aria-labelledby="legacy-routes-tab">
        <div v-if="hasActiveRun" class="legacy-run-card" :class="{ paused: runStatus === 'paused' }" role="status">
          <span class="legacy-run-dot" aria-hidden="true"></span>
          <div><strong>{{ runStatusLabel }} · {{ activeRouteName }}</strong><p v-if="currentPointName">当前点位：{{ currentPointName }}</p><p v-else>状态来自最近一次读取，可手动刷新。</p></div>
        </div>

        <div class="legacy-section-heading"><div><h3>巡游路线</h3><p>选择路线，编辑点位顺序并控制已发布版本。</p></div><button type="button" class="button secondary" :disabled="Boolean(busy)" @click="newRoute"><Icon name="plus" :size="16" />新建路线</button></div>

        <div v-if="!routes.length && !creatingRoute" class="legacy-empty"><Icon name="room" :size="30" /><h3>从第一条路线开始</h3><p>路线把已准备的点位串成一次巡游。</p><button type="button" class="button primary" @click="newRoute">创建路线</button></div>
        <div v-if="routes.length" class="legacy-route-list" aria-label="已有路线">
          <button v-for="route in routes" :key="route.id" type="button" class="legacy-route-card" :class="{ selected: route.id === selectedRouteId && !creatingRoute }" @click="selectRoute(route)">
            <span><strong>{{ route.name }}</strong><small>{{ route.pointIds?.length || 0 }} 个点位 · 重复 {{ route.repeatCount || 1 }} 次</small></span>
            <span class="legacy-badge" :class="String(route.status).toLowerCase() === 'published' ? 'success' : 'neutral'">{{ routeStatus(route) }}</span>
          </button>
        </div>

        <form v-if="creatingRoute || selectedRoute" class="legacy-route-editor" @submit.prevent="saveRoute">
          <fieldset class="legacy-form-lock" :disabled="Boolean(busy)">
          <div class="legacy-editor-heading"><div><h3>{{ creatingRoute ? '新路线' : routeForm.name }}</h3><p v-if="!creatingRoute">版本 {{ routeForm.version ?? '—' }}<span v-if="routeForm.updatedAt"> · 更新于 {{ formatDate(routeForm.updatedAt) }}</span></p></div><span class="legacy-badge" :class="routePublished ? 'success' : 'neutral'">{{ creatingRoute ? '草稿' : routePublished ? '已发布' : '未发布' }}</span></div>
          <div class="legacy-form-grid">
            <label class="field"><span>路线名称</span><input v-model="routeForm.name" required maxlength="80" placeholder="例如：一层展厅巡游"></label>
            <label class="field"><span>机器人</span><select v-model="routeForm.robotId" required><option value="" disabled>选择机器人</option><option v-for="robot in robots" :key="robot.id" :value="robot.id">{{ robot.name || robot.deviceId || robot.id }} · {{ robot.online ? '在线' : '离线' }}</option></select></label>
            <label class="field"><span>重复次数</span><input v-model.number="routeForm.repeatCount" type="number" min="1" step="1" required inputmode="numeric"></label>
          </div>

          <div class="legacy-order-section">
            <div class="legacy-order-heading"><div><h4>点位顺序</h4><p>按巡游经过的先后排列。</p></div><span>{{ routeForm.pointIds.length }} 个点位</span></div>
            <div v-if="routeForm.pointIds.length" class="legacy-order-list">
              <article v-for="(id, index) in routeForm.pointIds" :key="`${id}-${index}`" class="legacy-order-item">
                <span class="legacy-order-number">{{ index + 1 }}</span>
                <div><strong>{{ pointName(id) }}</strong><span v-if="!points.find(point => point.id === id)?.verified" class="legacy-badge warning">未核验</span></div>
                <div class="legacy-order-actions"><button type="button" class="text-button" :disabled="index === 0" :aria-label="`上移 ${pointName(id)}`" @click="moveRoutePoint(index, -1)">上移</button><button type="button" class="text-button" :disabled="index === routeForm.pointIds.length - 1" :aria-label="`下移 ${pointName(id)}`" @click="moveRoutePoint(index, 1)">下移</button><button type="button" class="text-button" :aria-label="`移除 ${pointName(id)}`" @click="removeRoutePoint(index)">移除</button></div>
              </article>
            </div>
            <p v-else class="legacy-empty-inline">还没有点位。添加后，可在这里调整顺序。</p>
            <div class="legacy-add-point"><label class="field"><span>添加点位</span><select v-model="pointToAdd"><option value="">选择要加入的点位</option><option v-for="point in availableRoutePoints" :key="point.id" :value="point.id">{{ point.name }}</option></select></label><button type="button" class="button secondary" :disabled="!pointToAdd" @click="addRoutePoint">加入路线</button></div>
            <button v-if="!points.length" type="button" class="text-button" @click="segment = 'points'">先准备点位</button>
          </div>

          <div class="legacy-save-row"><button type="submit" class="button primary" :disabled="Boolean(busy) || !routeDirty || !routeForm.name.trim() || Number(routeForm.repeatCount) < 1">{{ busy === 'route' ? '正在保存…' : '保存路线' }}</button><button v-if="creatingRoute && routes.length" type="button" class="button subtle" @click="cancelNewRoute">取消</button><span class="muted">{{ routeDirty ? '有未保存的修改' : '已保存' }}</span></div>
          </fieldset>
        </form>

        <section v-if="routeForm.id && !creatingRoute" class="legacy-operations" aria-label="发布与运行">
          <div class="legacy-publish-row"><div><h3>发布与运行</h3><p>发布只代表路线资料完整，不等于现场或物理运行已验收。</p></div><button v-if="!routePublished" type="button" class="button secondary" :disabled="Boolean(busy) || routeDirty" @click="publishRoute">{{ busy === 'publish' ? '正在发布…' : '发布路线' }}</button><span v-else class="legacy-badge success">当前版本已发布</span></div>
          <div class="legacy-control-actions">
            <button v-if="!selectedActiveRun" type="button" class="button primary" :disabled="!canStart" @click="controlRoute('start')">{{ busy === 'control:start' ? '正在开始…' : '开始巡游' }}</button>
            <template v-else>
              <button v-if="runStatus === 'running'" type="button" class="button secondary" :disabled="Boolean(busy)" @click="controlRoute('pause')">暂停</button>
              <button v-if="runStatus === 'paused'" type="button" class="button primary" :disabled="Boolean(busy)" @click="controlRoute('resume')">继续</button>
              <button type="button" class="button secondary" :disabled="Boolean(busy) || runStatus !== 'running' || activeRun?.phase !== 'speaking'" @click="controlRoute('skip')">跳过当前点</button>
              <div class="legacy-stop-action"><button type="button" class="button danger" :disabled="Boolean(busy)" @click="controlRoute('stop')">停止巡游</button><p>不是底盘急停。紧急情况请使用机器人自身的急停装置。</p></div>
            </template>
          </div>
          <p v-if="!selectedActiveRun && startBlockReason" class="helper">{{ startBlockReason }}</p>
          <p class="helper">暂停会停止本端音频发送；继续时不会重发已确认的移动目标，当前讲解可能从头重播。刷新或重新连接不会自动恢复播报或移动。</p>
        </section>
      </section>

      <section v-else-if="segment === 'points'" id="legacy-points-panel" class="legacy-tab-panel" role="tabpanel" aria-labelledby="legacy-points-tab">
        <div class="legacy-section-heading"><div><h3>点位内容</h3><p>正文与音频归属于点位；现场引用放在高级信息中。</p></div><button v-if="adminScope" type="button" class="button primary" :disabled="Boolean(busy)" @click="openPoint()"><Icon name="plus" :size="16" />新建点位</button></div>
        <div v-if="!points.length" class="legacy-empty"><Icon name="book" :size="30" /><h3>还没有巡游点位</h3><p>{{ adminScope ? '先创建并核验一个现场点位，再加入路线。' : '平台管理员导入或创建现场点位后，您就可以编辑内容并编排路线。' }}</p><button v-if="adminScope" type="button" class="button primary" @click="openPoint()">创建点位</button></div>
        <div v-else class="legacy-point-grid">
          <article v-for="point in points" :key="point.id" class="legacy-point-card">
            <div class="legacy-point-heading"><div><h4>{{ point.name }}</h4><p>{{ robotName(point.robotId) }}</p></div><span class="legacy-badge" :class="point.verified ? 'success' : 'warning'">{{ point.verified ? '已核验' : '未核验' }}</span></div>
            <p class="legacy-point-body">{{ point.body || '此点位使用已选房间音频。' }}</p>
            <div class="legacy-point-meta"><span>{{ point.playMode === 'mp3' ? 'MP3' : 'TTS' }}</span><span v-if="point.playMode === 'mp3'">{{ point.audioAssetIds?.length || 0 }} 段音频</span><span v-if="point.mapName">{{ point.mapName }}</span></div>
            <button type="button" class="button secondary" @click="openPoint(point)"><Icon name="edit" :size="16" />编辑点位</button>
          </article>
        </div>
      </section>

      <section v-else id="legacy-transit-panel" class="legacy-tab-panel" role="tabpanel" aria-labelledby="legacy-transit-tab">
        <div class="legacy-section-heading"><div><h3>点位之间的过渡</h3><p>设置机器人前往下一点位时的语音播放方式。</p></div></div>
        <div class="legacy-transit-note"><Icon name="info" :size="20" /><p>过渡使用独立的 <strong>transit</strong> 模型与语音，不沿用定点/巡游的 <strong>cruise</strong> 配置。这里保存时只更新过渡设置，不覆盖定点配置。</p></div>
        <form class="legacy-transit-form" @submit.prevent="saveTransit">
          <fieldset class="legacy-form-lock" :disabled="Boolean(busy)">
          <label class="checkbox-label legacy-transit-enable"><input v-model="transitForm.enabled" type="checkbox"><span><strong>启用过渡播放</strong><small>关闭后，机器人移动时不会播放过渡内容。</small></span></label>
          <div class="legacy-speech-options" role="radiogroup" aria-label="过渡语音路线">
            <label :class="{ selected: transitForm.route === 'tts' }"><input v-model="transitForm.route" type="radio" value="tts"><span><strong>TTS</strong><small>使用独立 transit 模型生成过渡语音</small></span></label>
            <label :class="{ selected: transitForm.route === 'mp3' }"><input v-model="transitForm.route" type="radio" value="mp3"><span><strong>MP3</strong><small>播放本直播间的房间音频</small></span></label>
          </div>
          <label v-if="transitForm.route === 'tts'" class="field"><span>过渡讲解文字</span><textarea v-model="transitForm.text" rows="4" maxlength="4000" :required="transitForm.enabled" placeholder="例如：接下来，请跟随我前往下一个展项。"></textarea></label>
          <LegacyAudioPicker v-if="transitForm.route === 'mp3'" v-model="transitForm.audioAssetIds" :assets="assets" :content-base="roomScope" />
          <label class="field legacy-playback-field"><span>播放模式</span><select v-model="transitForm.playbackMode"><option value="repeat-one">单曲循环</option><option value="shuffle">随机轮播</option></select></label>
          </fieldset>
          <div class="legacy-save-row"><button type="submit" class="button primary" :disabled="Boolean(busy) || !transitDirty">{{ busy === 'transit' ? '正在保存…' : '保存过渡设置' }}</button><span class="muted">{{ transitDirty ? '有未保存的修改' : '已保存' }}</span></div>
        </form>
      </section>
    </template>

    <Dialog v-if="pointDialog" :title="pointForm.id ? '编辑巡游点位' : '新建巡游点位'" subtitle="内容与媒体跟随点位；地图和目标信息仅在需要时展开。" @close="closePoint">
      <form class="legacy-point-form" @submit.prevent="savePoint">
        <fieldset class="legacy-form-lock" :disabled="Boolean(busy)">
        <label class="field"><span>点位名称</span><input v-model="pointForm.name" autofocus required maxlength="80" placeholder="例如：入口大厅"></label>
        <label class="field"><span>讲解正文 <small v-if="pointForm.playMode === 'mp3'">可选</small></span><textarea v-model="pointForm.body" rows="6" maxlength="50000" :required="pointForm.playMode === 'tts'" placeholder="写下这个点位的真实介绍与讲解内容"></textarea></label>
        <label class="field"><span>播放方式</span><select v-model="pointForm.playMode"><option value="tts">文字转语音（TTS）</option><option value="mp3">房间音频（MP3）</option></select></label>
        <LegacyAudioPicker v-if="pointForm.playMode === 'mp3'" v-model="pointForm.audioAssetIds" :assets="assets" :content-base="roomScope" />

        <details v-if="adminScope || pointHasSiteInfo" class="legacy-advanced">
          <summary>高级现场信息 <small>map / path / goal</small></summary>
          <div v-if="adminScope" class="legacy-advanced-fields">
            <label class="field"><span>机器人</span><select v-model="pointForm.robotId"><option value="">未指定</option><option v-for="robot in robots" :key="robot.id" :value="robot.id">{{ robot.name || robot.deviceId || robot.id }} · {{ robot.online ? '在线' : '离线' }}</option></select></label>
            <label class="field"><span>地图 mapName</span><input v-model="pointForm.mapName" maxlength="200" autocomplete="off"></label>
            <label class="field"><span>路径 pathName</span><input v-model="pointForm.pathName" maxlength="200" autocomplete="off"></label>
            <label class="field"><span>目标 goalId</span><input v-model="pointForm.goalId" maxlength="200" autocomplete="off"></label>
            <label class="field"><span>目标对象 goalObject</span><textarea v-model="pointForm.goalObject" rows="3" maxlength="10000" placeholder="目标标识或现场系统所需对象"></textarea></label>
          </div>
          <dl v-else class="legacy-site-summary">
            <div><dt>机器人</dt><dd>{{ robotName(pointForm.robotId) }}</dd></div><div v-if="pointForm.deviceId"><dt>设备</dt><dd>{{ pointForm.deviceId }}</dd></div><div v-if="pointForm.mapName"><dt>地图</dt><dd>{{ pointForm.mapName }}</dd></div><div v-if="pointForm.pathName"><dt>路径</dt><dd>{{ pointForm.pathName }}</dd></div><div v-if="pointForm.goalId"><dt>目标</dt><dd>{{ pointForm.goalId }}</dd></div><div v-if="pointForm.goalObject"><dt>目标对象</dt><dd>{{ pointForm.goalObject }}</dd></div>
          </dl>
          <p v-if="pointForm.sourceHash" class="legacy-source-hash">sourceHash：{{ pointForm.sourceHash }}</p>
        </details>

        <div class="legacy-verification"><div><strong>{{ pointForm.verified ? '点位资料已核验' : '点位尚未核验' }}</strong><p>{{ pointForm.verifiedAt ? `核验时间：${formatDate(pointForm.verifiedAt)}` : '未核验点位可以编辑和保存，但不能开始巡游。' }}</p></div><button v-if="platformAdmin && scoped && tenantId && pointForm.id && !pointForm.verified" type="button" class="button secondary" :disabled="Boolean(busy)" @click="verifyPoint">{{ busy === 'verify' ? '正在核验…' : '核验点位' }}</button></div>
        <p class="helper">核验仅确认资料状态，不代表现场或物理运行已验收。</p>
        </fieldset>
        <p v-if="pointError" class="form-error" role="alert">{{ pointError }}</p>
        <div class="dialog-actions"><button type="button" class="button secondary" :disabled="Boolean(busy)" @click="closePoint">取消</button><button type="submit" class="button primary" :disabled="Boolean(busy)">{{ busy === 'point' ? '正在保存…' : '保存点位' }}</button></div>
      </form>
    </Dialog>
  </section>
</template>

<style scoped>
.legacy-tour { min-width: 0; margin: 0; padding: clamp(18px, 2.5vw, 28px); border-color: #e5e5ea; background: #fff; box-shadow: none; }
.legacy-tour-heading, .legacy-section-heading, .legacy-editor-heading, .legacy-publish-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.legacy-tour-heading { align-items: center; margin-bottom: 22px; }
.legacy-tour-heading h2 { margin: 5px 0 6px; font-size: 23px; letter-spacing: -.02em; }
.legacy-tour-heading p, .legacy-section-heading p, .legacy-publish-row p, .legacy-editor-heading p { color: #6e6e73; font-size: 14px; line-height: 1.6; }
.legacy-segments { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; margin-bottom: 22px; padding: 4px; border-radius: 14px; background: #ececf0; }
.legacy-segments button { min-height: 44px; padding: 10px 12px; border-radius: 11px; background: transparent; color: #6e6e73; font-size: 14px; font-weight: 600; }
.legacy-segments button.active { background: #fff; color: #1d1d1f; box-shadow: 0 1px 4px #1d1d1f14; }
.legacy-tab-panel { display: grid; gap: 20px; min-width: 0; }
.legacy-section-heading { align-items: center; }
.legacy-section-heading h3, .legacy-publish-row h3, .legacy-editor-heading h3 { margin-bottom: 5px; font-size: 18px; letter-spacing: -.01em; }
.legacy-robot-empty { display: flex; align-items: flex-start; gap: 13px; margin-bottom: 20px; padding: 16px; border: 1px solid #eadfbf; border-radius: 14px; background: #fffaf0; color: #745c25; }
.legacy-robot-empty svg { flex: none; margin-top: 2px; }
.legacy-robot-empty strong { font-size: 14px; }
.legacy-robot-empty p { margin-top: 4px; font-size: 14px; line-height: 1.6; }
.legacy-run-card { display: flex; align-items: flex-start; gap: 12px; padding: 16px; border-radius: 14px; background: #edf6ff; color: #175d96; }
.legacy-run-card.paused { background: #f5f5f7; color: #52525a; }
.legacy-run-dot { flex: none; width: 9px; height: 9px; margin-top: 7px; border-radius: 50%; background: #0071e3; }
.legacy-run-card.paused .legacy-run-dot { background: #86868b; }
.legacy-run-card strong { font-size: 14px; }
.legacy-run-card p { margin-top: 3px; font-size: 14px; }
.legacy-estimated { margin-bottom: 20px; padding: 12px 14px; border: 1px solid #eadfbf; border-radius: 12px; background: #fffaf0; color: #745c25; font-size: 14px; font-weight: 600; }
.legacy-route-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(230px, 100%), 1fr)); gap: 10px; }
.legacy-route-card { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 76px; padding: 14px; border: 1px solid #e5e5ea; border-radius: 14px; background: #fff; color: #1d1d1f; text-align: left; }
.legacy-route-card.selected { border-color: #7fb6eb; background: #f7fbff; }
.legacy-route-card > span:first-child { min-width: 0; }
.legacy-route-card strong, .legacy-route-card small { display: block; overflow-wrap: anywhere; }
.legacy-route-card strong { font-size: 14px; }
.legacy-route-card small { margin-top: 5px; color: #6e6e73; font-size: 13px; line-height: 1.5; }
.legacy-badge { display: inline-flex; align-items: center; justify-content: center; flex: none; min-height: 26px; padding: 3px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; white-space: nowrap; }
.legacy-badge.neutral { background: #f0f0f2; color: #626268; }
.legacy-badge.success { background: #eaf5ed; color: #35734a; }
.legacy-badge.warning { background: #fff3d9; color: #80601d; }
.legacy-route-editor, .legacy-operations, .legacy-transit-form { display: grid; gap: 20px; padding-top: 22px; border-top: 1px solid #e5e5ea; }
.legacy-form-lock { display: grid; gap: 20px; min-width: 0; }
.legacy-form-grid { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr) minmax(110px, .55fr); gap: 14px; }
.legacy-form-grid .field { margin: 0; }
.legacy-form-grid input, .legacy-form-grid select, .legacy-point-form input, .legacy-point-form select, .legacy-point-form textarea, .legacy-transit-form select { font-size: 16px; }
.legacy-order-section { display: grid; gap: 12px; padding: 18px; border-radius: 16px; background: #f5f5f7; }
.legacy-order-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.legacy-order-heading h4 { margin: 0; font-size: 15px; }
.legacy-order-heading p, .legacy-order-heading > span { margin-top: 3px; color: #6e6e73; font-size: 13px; }
.legacy-order-list { display: grid; gap: 8px; }
.legacy-order-item { display: grid; grid-template-columns: 28px minmax(0, 1fr) auto; align-items: center; gap: 10px; min-height: 58px; padding: 8px 10px; border: 1px solid #e5e5ea; border-radius: 12px; background: #fff; }
.legacy-order-number { display: grid; place-items: center; width: 26px; height: 26px; border-radius: 50%; background: #f0f0f2; color: #6e6e73; font-size: 13px; }
.legacy-order-item > div:nth-child(2) { display: flex; align-items: center; gap: 8px; min-width: 0; }
.legacy-order-item strong { overflow-wrap: anywhere; font-size: 14px; }
.legacy-order-actions { display: flex; gap: 2px; }
.legacy-order-actions .text-button { min-height: 44px; padding: 8px; font-size: 13px; }
.legacy-add-point { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: end; gap: 10px; }
.legacy-add-point .field { margin: 0; }
.legacy-add-point select { min-height: 46px; font-size: 16px; background: #fff; }
.legacy-empty, .legacy-empty-inline { color: #6e6e73; text-align: center; }
.legacy-empty { display: grid; justify-items: center; gap: 12px; padding: 38px 18px; border: 1px dashed #d2d2d7; border-radius: 16px; background: #fafafa; }
.legacy-empty h3 { color: #1d1d1f; font-size: 18px; }
.legacy-empty p, .legacy-empty-inline { font-size: 14px; line-height: 1.6; }
.legacy-empty-inline { padding: 16px; }
.legacy-save-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.legacy-publish-row { align-items: center; }
.legacy-control-actions { display: flex; align-items: flex-start; gap: 10px; flex-wrap: wrap; }
.legacy-stop-action { display: flex; align-items: center; gap: 10px; flex: 1 1 280px; }
.legacy-stop-action p { max-width: 300px; color: #8b4b45; font-size: 13px; line-height: 1.5; }
.legacy-point-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(250px, 100%), 1fr)); gap: 12px; }
.legacy-point-card { display: grid; gap: 14px; align-content: start; padding: 18px; border: 1px solid #e5e5ea; border-radius: 16px; background: #fff; }
.legacy-point-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.legacy-point-heading h4 { margin: 0; overflow-wrap: anywhere; font-size: 17px; }
.legacy-point-heading p { margin-top: 4px; color: #6e6e73; font-size: 13px; }
.legacy-point-body { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 4; color: #424245; font-size: 14px; line-height: 1.7; white-space: pre-wrap; overflow-wrap: anywhere; }
.legacy-point-meta { display: flex; gap: 8px; flex-wrap: wrap; color: #6e6e73; font-size: 13px; }
.legacy-point-meta span { padding: 4px 8px; border-radius: 7px; background: #f5f5f7; }
.legacy-point-card > .button { justify-self: start; }
.legacy-transit-note { display: flex; align-items: flex-start; gap: 11px; padding: 16px; border-radius: 14px; background: #f5f5f7; color: #52525a; }
.legacy-transit-note svg { flex: none; margin-top: 2px; color: #0071e3; }
.legacy-transit-note p { font-size: 14px; line-height: 1.65; }
.legacy-transit-enable { min-height: 52px; margin-bottom: 16px; padding: 13px 15px; border: 1px solid #e5e5ea; border-radius: 14px; background: #f5f5f7; }
.legacy-transit-enable span, .legacy-transit-enable small { display: block; }
.legacy-transit-enable small { margin-top: 3px; color: #6e6e73; line-height: 1.5; }
.legacy-speech-options { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.legacy-speech-options label { display: flex; align-items: flex-start; gap: 11px; min-height: 78px; padding: 15px; border: 1px solid #e5e5ea; border-radius: 14px; cursor: pointer; }
.legacy-speech-options label.selected { border-color: #7fb6eb; background: #f7fbff; }
.legacy-speech-options input { flex: none; width: 18px; height: 18px; margin: 3px 0 0; padding: 0; accent-color: #0071e3; }
.legacy-speech-options strong, .legacy-speech-options small { display: block; }
.legacy-speech-options strong { font-size: 15px; }
.legacy-speech-options small { margin-top: 5px; color: #6e6e73; font-size: 13px; line-height: 1.5; }
.legacy-playback-field { max-width: 360px; margin: 0; }
.legacy-point-form { display: grid; gap: 18px; }
.legacy-point-form .field { margin: 0; }
.legacy-advanced { overflow: hidden; border: 1px solid #e5e5ea; border-radius: 14px; }
.legacy-advanced summary { display: flex; align-items: center; gap: 8px; min-height: 48px; padding: 12px 14px; background: #f5f5f7; font-size: 14px; font-weight: 600; cursor: pointer; }
.legacy-advanced summary small { margin-left: auto; color: #6e6e73; font-size: 12px; font-weight: 400; }
.legacy-advanced-fields { display: grid; gap: 14px; padding: 16px; }
.legacy-advanced-fields .field { margin: 0; }
.legacy-site-summary { display: grid; gap: 10px; margin: 0; padding: 16px; }
.legacy-site-summary div { display: grid; grid-template-columns: 90px minmax(0, 1fr); gap: 10px; font-size: 14px; }
.legacy-site-summary dt { color: #6e6e73; }
.legacy-site-summary dd { margin: 0; overflow-wrap: anywhere; }
.legacy-source-hash { padding: 0 16px 16px; color: #6e6e73; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; overflow-wrap: anywhere; }
.legacy-verification { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 14px; border-radius: 14px; background: #f5f5f7; }
.legacy-verification strong { font-size: 14px; }
.legacy-verification p { margin-top: 4px; color: #6e6e73; font-size: 13px; line-height: 1.5; }
@media (max-width: 720px) {
  .legacy-form-grid { grid-template-columns: 1fr; }
  .legacy-order-item { grid-template-columns: 28px minmax(0, 1fr); }
  .legacy-order-actions { grid-column: 1 / -1; justify-content: flex-end; border-top: 1px solid #ededf0; }
}
@media (max-width: 520px) {
  .legacy-tour { padding: 18px 15px; border-radius: 18px; }
  .legacy-tour-heading { align-items: flex-start; }
  .legacy-tour-heading h2 { font-size: 21px; }
  .legacy-tour-heading .button { padding-inline: 13px; }
  .legacy-section-heading, .legacy-editor-heading, .legacy-publish-row { align-items: flex-start; flex-direction: column; }
  .legacy-section-heading .button, .legacy-publish-row .button { width: 100%; }
  .legacy-add-point { grid-template-columns: 1fr; }
  .legacy-add-point .button { width: 100%; }
  .legacy-speech-options { grid-template-columns: 1fr; }
  .legacy-stop-action { align-items: flex-start; flex-direction: column; }
  .legacy-control-actions > .button, .legacy-stop-action, .legacy-stop-action .button { width: 100%; }
  .legacy-verification { align-items: flex-start; flex-direction: column; }
  .legacy-verification .button { width: 100%; }
}
@media (prefers-reduced-motion: reduce) {
  .legacy-tour *, .legacy-tour *::before, .legacy-tour *::after { scroll-behavior: auto; transition: none; }
}
</style>
