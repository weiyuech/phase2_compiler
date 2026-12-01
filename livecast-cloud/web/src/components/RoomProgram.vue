<script setup>
import { computed, reactive, ref, watch, onBeforeUnmount } from 'vue'
import { api } from '../api.js'
import Icon from './Icon.vue'
import Dialog from './Dialog.vue'
import RobotPlayback from './RobotPlayback.vue'

const props = defineProps({ room: Object, tenantId: String, outputTarget: { type: String, default: 'robot' }, browserReady: Boolean, showContent: { type: Boolean, default: true } })
const form = reactive({ stationaryGroups: [], activeStationaryGroupId: '', stationarySpeech: { route: 'tts', audioAssetIds: [], playbackMode: 'repeat-one' } })
const poolGroupId = ref('')
const assets = ref([])
const loaded = ref(false)
const busy = ref(false)
const error = ref('')
const notice = ref('')
const addGroupError = ref('')
const saved = ref('')
const pendingAction = ref('')
const deleteTarget = ref(null)
const stationaryRunning = ref(false)
const stationaryPreparing = ref(false)
const archive = computed(() => assets.value.filter(asset => asset.source === 'stationary-tts'))
const refreshing = ref(false)
const archiveError = ref('')
const archiveWarning = ref(null)
let lastRefresh = 0, libraryVersion = 0
function updatePlaybackState(state) {
  const wasRunning = stationaryRunning.value
  archiveWarning.value = state.archiveWarning || null
  stationaryRunning.value = state.enabled
  stationaryPreparing.value = state.preparing
  if ((state.enabled && Date.now() - lastRefresh >= 8000) || (wasRunning && !state.enabled)) refreshLibrary()
}
async function refreshLibrary() {
  if (!loaded.value || busy.value || refreshing.value) return
  const e = epoch
  const version = libraryVersion
  refreshing.value = true
  archiveError.value = ''
  lastRefresh = Date.now()
  try {
    const library = await api(base() + '/assets', { signal: controller.signal })
    if (e === epoch && version === libraryVersion && !busy.value) assets.value = library.assets || []
  } catch (err) {
    if (e === epoch && err.name !== 'AbortError') archiveError.value = err.message
  } finally {
    if (e === epoch) refreshing.value = false
  }
}
let epoch = 0, controller
const base = () => props.tenantId ? `/admin/customers/${encodeURIComponent(props.tenantId)}/sets/${encodeURIComponent(props.room.id)}` : `/rooms/${encodeURIComponent(props.room.id)}`
function programFields(program) {
  return {
    stationaryGroups: program.stationaryGroups.map(({ id, name, text }) => ({ id, name, text })),
    activeStationaryGroupId: program.activeStationaryGroupId,
    stationarySpeech: {
      route: program.stationarySpeech.route,
      playbackMode: program.stationarySpeech.playbackMode,
      audioAssetIds: [...program.stationarySpeech.audioAssetIds],
    },
  }
}
function acceptProgram(program) {
  const fields = programFields(program)
  addGroupError.value = ''
  Object.assign(form, fields)
  saved.value = JSON.stringify(fields)
  if (!fields.stationaryGroups.some(group => group.id === poolGroupId.value)) poolGroupId.value = ''
}
const activeGroup = computed(() => form.stationaryGroups.find(group => group.id === form.activeStationaryGroupId))
const namesById = computed(() => new Map(form.stationaryGroups.map(group => [group.id, group.name])))
const groupError = computed(() => {
  const names = form.stationaryGroups.map(group => group.name.trim())
  if (names.includes('')) return '请为每个定点填写名称。'
  if (new Set(names).size !== names.length) return '同一直播间内的定点名称不能重复。'
  return ''
})
const dirty = computed(() => JSON.stringify(form) !== saved.value)
const canEditRoute = computed(() => Boolean(props.room))
const locked = computed(() => busy.value || stationaryRunning.value || stationaryPreparing.value)
const visibleAssets = computed(() => poolGroupId.value
  ? assets.value.filter(asset => asset.stationaryGroupId === poolGroupId.value)
  : assets.value)
const selectedAssetIds = computed(() => new Set(form.stationarySpeech.audioAssetIds))
const assetsById = computed(() => new Map(assets.value.map(asset => [asset.id, asset])))
const selectedAssets = computed(() => form.stationarySpeech.audioAssetIds.map(id => assetsById.value.get(id)).filter(Boolean))
const shuffle = computed(() => form.stationarySpeech.playbackMode === 'shuffle')
const playable = asset => !shuffle.value || !asset.legacySentence
const visiblePlayable = computed(() => visibleAssets.value.filter(playable))
const visibleSelectedCount = computed(() => visiblePlayable.value.filter(asset => selectedAssetIds.value.has(asset.id)).length)
const selectedPlayable = computed(() => selectedAssets.value.filter(playable))
const playlistSummary = computed(() => {
  const tracks = selectedPlayable.value
  const skipped = selectedAssets.value.length - tracks.length
  const groups = new Set(tracks.map(asset => asset.stationaryGroupId).filter(Boolean))
  const uploads = tracks.filter(asset => asset.source === 'upload').length
  return [
    `播放列表共 ${tracks.length} 段`,
    groups.size && `来自 ${groups.size} 个定点`,
    uploads && `含 ${uploads} 段上传音频`,
    skipped && `已跳过 ${skipped} 段旧版分句`,
  ].filter(Boolean).join(' · ')
})
const loopTrack = computed({ get: () => form.stationarySpeech.audioAssetIds[0] || '', set: id => { form.stationarySpeech.audioAssetIds = [id, ...form.stationarySpeech.audioAssetIds.filter(item => item !== id)] } })
const mp3EnableNote = computed(() => {
  if (form.stationarySpeech.route !== 'mp3' || selectedPlayable.value.length) return ''
  return selectedAssets.value.length
    ? '已选音频均为旧版分句。请勾选整轮录音或上传的 MP3 并保存，或切换为单曲循环。'
    : '请选择至少一段 MP3 并保存后开启播报。'
})
const canSelectAssets = computed(() => loaded.value && canEditRoute.value && !locked.value && form.stationarySpeech.route === 'mp3')
const canSave = computed(() => loaded.value && !locked.value && dirty.value && !groupError.value)
function addGroup() {
  if (locked.value) return
  if (form.stationaryGroups.length >= 12) {
    addGroupError.value = '每间最多 12 个定点，无法新增。'
    return
  }
  const names = new Set(form.stationaryGroups.map(group => group.name.trim()))
  let number = form.stationaryGroups.length + 1
  while (names.has('定点' + number)) number++
  const group = { id: crypto.randomUUID(), name: '定点' + number, text: '' }
  form.stationaryGroups.push(group)
  form.activeStationaryGroupId = group.id
}
function assetGroupName(asset) {
  return namesById.value.get(asset.stationaryGroupId) || (asset.source === 'stationary-tts' ? '未分组录音' : '上传音频')
}
function clearPending() { pendingAction.value = ''; deleteTarget.value = null }

async function load() {
  const e = ++epoch
  controller?.abort()
  controller = new AbortController()
  loaded.value = false; busy.value = false; refreshing.value = false; lastRefresh = 0; archiveError.value = ''; error.value = ''; notice.value = ''; clearPending()
  poolGroupId.value = ''
  if (!props.room) return
  try {
    const [data, library] = await Promise.all([api(base() + '/program', { signal: controller.signal }), canEditRoute.value ? api(base() + '/assets', { signal: controller.signal }) : Promise.resolve({ assets: [] })])
    if (e !== epoch) return
    acceptProgram(data.program)
    assets.value = library.assets || []
    loaded.value = true
  } catch (err) { if (e === epoch && err.name !== 'AbortError') error.value = err.message }
}
watch(() => `${props.tenantId || ''}/${props.room?.id || ''}`, load, { immediate: true })
onBeforeUnmount(() => { epoch++; controller?.abort(); clearPending() })

async function save() {
  if (!canSave.value) return
  const e = epoch
  busy.value = true; error.value = ''; notice.value = ''
  try {
    const latest = (await api(base() + '/program', { signal: controller.signal })).program
    if (e !== epoch) return
    const previous = programFields(latest)
    if (JSON.stringify(previous) !== saved.value) {
      throw new Error('定点资料或输出路线已在其他页面更新，请重新读取后再保存。')
    }
    const body = { revision: latest.revision }
    for (const key of ['stationaryGroups', 'activeStationaryGroupId', 'stationarySpeech']) {
      if (JSON.stringify(form[key]) !== JSON.stringify(previous[key])) body[key] = form[key]
    }
    const data = await api(base() + '/program', { method: 'PUT', signal: controller.signal, body })
    if (e !== epoch) return
    acceptProgram(data.program)
    clearPending()
    notice.value = '定点资料与播放方式已保存。'
  } catch (err) { if (e === epoch && err.name !== 'AbortError') error.value = err.message }
  finally { if (e === epoch) busy.value = false }
}
function selectAllAssets() {
  if (!canSelectAssets.value) return
  const selected = form.stationarySpeech.audioAssetIds
  form.stationarySpeech.audioAssetIds = [...selected, ...visiblePlayable.value.map(asset => asset.id).filter(id => !selectedAssetIds.value.has(id))]
}
function clearAssetSelection() {
  if (!canSelectAssets.value) return
  const visible = new Set(visibleAssets.value.map(asset => asset.id))
  form.stationarySpeech.audioAssetIds = form.stationarySpeech.audioAssetIds.filter(id => !visible.has(id))
}
function toggleAsset(id) {
  if (!canSelectAssets.value) return
  const ids = form.stationarySpeech.audioAssetIds
  form.stationarySpeech.audioAssetIds = ids.includes(id) ? ids.filter(item => item !== id) : [...ids, id]
}
async function upload(event) {
  const file = event.target.files?.[0]
  event.target.value = ''
  if (!file || !canSelectAssets.value) return
  if (!/\.mp3$/i.test(file.name) || file.size < 1 || file.size > 5 * 1024 * 1024) { error.value = '请选择不超过 5 MB 的 MP3 文件。'; return }
  busy.value = true; error.value = ''; notice.value = ''
  libraryVersion++
  const e = epoch
  try {
    const data = new FormData(); data.append('file', file)
    const uploaded = await api(base() + '/assets', { method: 'POST', formData: data, signal: controller.signal })
    if (e !== epoch) return
    const library = await api(base() + '/assets', { signal: controller.signal })
    if (e !== epoch) return
    assets.value = library.assets || []
    if (uploaded.asset?.id && !form.stationarySpeech.audioAssetIds.includes(uploaded.asset.id)) form.stationarySpeech.audioAssetIds.push(uploaded.asset.id)
    poolGroupId.value = ''
    notice.value = 'MP3 已上传到本直播间，请保存定点设置以加入播放列表。'
  } catch (err) { if (e === epoch && err.name !== 'AbortError') error.value = err.message }
  finally { if (e === epoch) busy.value = false }
}
async function removeAsset(asset) {
  if (locked.value) return
  if (dirty.value) { error.value = '请先保存定点设置，再移除音频。'; return }
  deleteTarget.value = asset; pendingAction.value = 'delete'
}
async function confirmDelete() {
  const asset = deleteTarget.value
  if (!asset || locked.value) return
  busy.value = true; error.value = ''; notice.value = ''
  libraryVersion++
  const e = epoch
  try {
    await api(base() + '/assets/' + encodeURIComponent(asset.id), { method: 'DELETE', body: {}, signal: controller.signal })
    if (e !== epoch) return
    const [data, library] = await Promise.all([api(base() + '/program', { signal: controller.signal }), api(base() + '/assets', { signal: controller.signal })])
    if (e !== epoch) return
    acceptProgram(data.program)
    assets.value = library.assets || []
    clearPending()
    notice.value = '音频已从本直播间移除。'
  } catch (err) { if (e === epoch && err.name !== 'AbortError') error.value = err.message }
  finally { if (e === epoch) busy.value = false }
}
</script>

<template>
  <section class="panel program-panel stationary-program" :class="{'feature-active':stationaryRunning,'feature-preparing':stationaryPreparing}" aria-label="定点讲解资料与输出路线"><div class="section-title"><div><span class="eyebrow">STATIONARY FLOW</span><h2>定点讲解</h2><p>准备讲解资料与播放方式。</p></div><RobotPlayback :room="room" :tenant-id="tenantId" :output-target="outputTarget" :browser-ready="browserReady" :can-enable="loaded&&!busy&&!dirty&&!mp3EnableNote" :enable-note="mp3EnableNote || undefined" @state="updatePlaybackState" /></div>
    <p v-if="error" class="form-error" role="alert">{{error}} <button class="text-button" :disabled="busy" @click="load">重新读取</button></p><p v-if="notice" class="settings-notice" role="status">{{notice}}</p><div v-if="!loaded&&!error" class="inline-loading">正在读取定点资料…</div>
    <template v-if="loaded">
      <template v-if="showContent && activeGroup">
        <div class="group-picker">
          <label class="field"><span>当前定点</span>
            <select v-model="form.activeStationaryGroupId" :disabled="locked">
              <option v-for="group in form.stationaryGroups" :key="group.id" :value="group.id">{{group.name || '未命名定点'}}</option>
            </select>
          </label>
          <label class="field"><span class="station-name-label">重命名</span>
            <input v-model="activeGroup.name" required maxlength="80" :disabled="locked">
          </label>
          <button type="button" class="button secondary" :disabled="locked" @click="addGroup">新增定点</button>
        </div>

        <p v-if="addGroupError" class="form-error" role="alert">{{addGroupError}}</p>
        <p v-if="groupError" class="form-error" role="alert">{{groupError}}</p>
        <label class="field"><span>定点讲解资料 <small>可留空</small></span>
          <textarea v-model="activeGroup.text" rows="5" maxlength="50000" :disabled="locked" placeholder="填写当前定点的讲解资料"/>
        </label>
        <p class="helper">{{stationaryRunning ? '关闭定点播报后可修改资料。' : 'TTS 使用当前定点的资料，生成的录音归入此定点。'}}</p>
      </template>
      <p v-else class="helper">讲解事实资料在「直播控制」中维护。这里选择本间定点的输出路线与音频池。</p>

      <div v-if="canEditRoute" class="speech-route-cards" role="radiogroup" aria-label="定点输出路线">
        <label :class="['speech-route-card',{selected:form.stationarySpeech.route==='tts'}]">
          <input v-model="form.stationarySpeech.route" type="radio" value="tts" :disabled="locked"/>
          <span><strong>TTS 路线</strong><small>改写资料，生成语音。</small></span>
        </label>
        <label :class="['speech-route-card',{selected:form.stationarySpeech.route==='mp3'}]">
          <input v-model="form.stationarySpeech.route" type="radio" value="mp3" :disabled="locked"/>
          <span><strong>MP3 路线</strong><small>循环播放本间音频。</small></span>
        </label>
      </div>
      <section v-if="canEditRoute && form.stationarySpeech.route === 'mp3'" class="stationary-audio-pool" aria-label="定点 MP3 音频池">
        <div class="section-title">
          <div><h3>本间音频池</h3><p>勾选要播放的 MP3，可按录音所属定点筛选。</p></div>
          <label class="button secondary audio-upload-button">上传 MP3<input class="visually-hidden" type="file" accept=".mp3,audio/mpeg" :disabled="!canSelectAssets" @change="upload"/></label>
        </div>
        <p class="helper">请上传 16 kHz 单声道 MP3，时长不超过 60 秒，每个文件不超过 5 MB。</p>
        <label class="field"><span>按定点筛选音频</span>
          <select v-model="poolGroupId">
            <option value="">全部定点（含上传音频）</option>
            <option v-for="group in form.stationaryGroups" :key="group.id" :value="group.id">{{group.name || '未命名定点'}}</option>
          </select>
        </label>
        <label class="pool-select-all">
          <input type="checkbox" :checked="visiblePlayable.length > 0 && visibleSelectedCount === visiblePlayable.length"
            :indeterminate="visibleSelectedCount > 0 && visibleSelectedCount < visiblePlayable.length"
            :disabled="!canSelectAssets || !visiblePlayable.length"
            @change="$event.target.checked ? selectAllAssets() : clearAssetSelection()">
          <span>{{poolGroupId ? '全选此定点' : '全选全部音频'}}</span>
          <small v-if="poolGroupId" class="muted">{{visibleSelectedCount}} / {{visiblePlayable.length}} 段可播放</small>
        </label>
        <div v-if="!visibleAssets.length" class="inline-notice">{{poolGroupId ? '这个定点还没有录音。' : '本直播间还没有音频文件。'}}</div>
        <div v-else class="stationary-asset-list" tabindex="0" role="region" aria-label="可选 MP3 列表">
          <article v-for="asset in visibleAssets" :key="asset.id" class="stationary-asset" :class="{'stationary-asset-static':asset.insertable===false}">
            <label><input type="checkbox" :checked="selectedAssetIds.has(asset.id)" :disabled="!canSelectAssets || (!playable(asset) && !selectedAssetIds.has(asset.id))" @change="toggleAsset(asset.id)"/>
              <span><strong :title="asset.name">{{asset.name}}</strong><small>{{assetGroupName(asset)}} · {{Math.ceil((asset.size||0)/1024)}} KB<span v-if="asset.legacySentence"> · 旧版分句，仅供单曲循环</span><span class="asset-tag" :class="asset.insertable===false?'asset-tag-off':'asset-tag-ok'">{{asset.insertable===false?'不可插播':'可插播'}}</span></small></span>
            </label>
            <button class="icon-button" :disabled="locked" :aria-label="`移除 ${asset.name}`" @click="removeAsset(asset)"><Icon name="trash" :size="16" /></button>
            <audio controls preload="none" :src="`/api/v1${base()}/assets/${encodeURIComponent(asset.id)}/content`" :aria-label="`试听 ${asset.name}`"/>
          </article>
        </div>
        <p role="status" class="playlist-count">{{playlistSummary}}</p>
        <div class="form-grid">
          <label class="field"><span>播放安排</span><select v-model="form.stationarySpeech.playbackMode" :disabled="locked"><option value="repeat-one">单曲循环</option><option value="shuffle">随机轮播</option></select></label>
          <label v-if="form.stationarySpeech.playbackMode === 'repeat-one' && selectedAssets.length" class="field"><span>循环曲目</span>
            <select v-model="loopTrack" :disabled="locked"><option v-for="asset in selectedAssets" :key="asset.id" :value="asset.id">{{asset.name}}</option></select>
          </label>
        </div>
      </section>
      <div class="program-actions">
        <button class="button primary" type="button" :disabled="!canSave" @click="save">{{busy?'正在处理…':'保存定点设置'}}</button>
        <span class="muted">{{dirty?'有未保存的修改':'已保存'}}</span>
      </div>
      <section class="stationary-audio-pool" aria-label="定点 TTS 录音">
        <div class="section-title">
          <div><h3>定点 TTS 录音</h3><p>每轮新讲解保存为一个完整 MP3，可下载或加入随机轮播。</p></div>
          <button type="button" class="button secondary" :disabled="busy||refreshing" @click="refreshLibrary">{{refreshing?'正在刷新…':'刷新录音'}}</button>
        </div>
        <p class="helper">容量满时，会先移除本间最早且未被使用的 TTS 录音。需要长期保留的录音请及时下载。</p>
        <p v-if="archiveWarning" class="inline-notice" role="status">{{archiveWarning.message}} 本次播报已有 {{archiveWarning.skipped}} 段未保存。</p>
        <p v-if="archiveError" class="form-error" role="alert">{{archiveError}}</p>
        <p v-if="!archive.length" class="inline-notice">本直播间还没有定点 TTS 录音。</p>
        <div v-else class="stationary-asset-list archive-list" tabindex="0" role="region" aria-label="定点 TTS 录音列表">
          <article v-for="asset in archive" :key="asset.id" class="stationary-asset">
            <div><strong :title="asset.name">{{asset.name}}</strong><small>{{assetGroupName(asset)}} · {{Math.ceil(asset.size/1024)}} KB · MP3</small></div>
            <div class="archive-actions">
              <a class="text-button" :href="`/api/v1${base()}/assets/${encodeURIComponent(asset.id)}/download`" :download="asset.name" :aria-label="`下载 ${asset.name}`">下载</a>
              <button type="button" class="icon-button" :disabled="locked" :aria-label="`删除录音 ${asset.name}`" @click="removeAsset(asset)"><Icon name="trash" :size="16" /></button>
            </div>
          </article>
        </div>
      </section>
    </template><Dialog v-if="pendingAction==='delete'" title="移除这段音频？" @close="!busy&&clearPending()"><p>从本直播间移除「{{deleteTarget?.name}}」后，已选播放列表会同步更新。</p><p v-if="error" class="form-error" role="alert">{{error}}</p><div class="dialog-actions"><button class="button secondary" type="button" :disabled="busy" @click="clearPending">取消</button><button class="button danger" type="button" :disabled="busy" @click="confirmDelete">{{busy?'正在移除…':'确认移除'}}</button></div></Dialog>
  </section>
</template>

<style scoped>
.stationary-program { container-type: inline-size; }
.group-picker {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr) auto;
  align-items: end;
  gap: clamp(.5rem, 1.5vw, .75rem);
}
.group-picker .field { display: grid; gap: .5rem; min-width: 0; margin: 0; }
.group-picker .field > span:first-child { margin: 0; line-height: 1.4; }
.group-picker .field > .station-name-label { font-weight: 400; }
.group-picker .field input, .group-picker .field select, .group-picker .button {
  height: 48px;
  margin: 0;
  padding-block: 0;
  line-height: 1.5;
}
.group-picker .field input, .group-picker .field select {
  min-width: 0;
  padding-inline-start: .625rem;
  font-size: 16px;
}
.group-picker .field input { padding-inline-end: .625rem; }
.group-picker .button { white-space: nowrap; padding-inline: clamp(.625rem, 2vw, 1.25rem); }
@container (max-width: 17rem) {
  .group-picker { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .group-picker .button { grid-column: 1 / -1; }
}
.pool-select-all { display: flex; align-items: center; gap: .5rem; width: fit-content; min-height: 40px; cursor: pointer; }
.pool-select-all input { width: 16px; height: 16px; padding: 0; margin: 0; accent-color: var(--blue); }
.playlist-count { margin: 1rem 0 .5rem; font-weight: 550; }
.stationary-asset-list { max-height: min(22rem, 46vh); overflow-y: auto; scrollbar-gutter: stable; }
.stationary-asset > label > span { min-width: 0; }
.stationary-asset-list:focus-visible { outline: 2px solid var(--blue); outline-offset: 3px; }
.archive-actions { display: flex; align-items: center; gap: .75rem; }
</style>
