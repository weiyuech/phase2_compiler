<script setup>
import { computed, ref, watch, onBeforeUnmount } from 'vue'
import { api } from '../api.js'
import Icon from './Icon.vue'
import BarrageRecap from './BarrageRecap.vue'
import BarrageReplyRules from './BarrageReplyRules.vue'

const props = defineProps({ room: Object, tenantId: String, outputTarget: { type: String, default: 'robot' }, browserReady: Boolean, allowRoomEdit: Boolean })
const emit = defineEmits(['edit-room'])
const program = ref(null)
const rules = ref([])
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const notice = ref('')
const playbackSaving = ref('')
const playbackError = ref('')
const robotSentenceInsertion = ref(false)
const live = ref(null)
const liveBusy = ref(false)
const liveAction = ref('')
const liveError = ref('')
const report = ref(null)
const recapBusy = ref(false)
const recapError = ref('')
let liveRead = 0
const fileInput = ref(null)
let controller, epoch = 0
const file = computed(() => program.value?.barrageKnowledgeFile || null)
const base = () => props.tenantId ? `/admin/customers/${encodeURIComponent(props.tenantId)}/sets/${encodeURIComponent(props.room.id)}` : `/rooms/${encodeURIComponent(props.room.id)}`
const documentUrl = computed(() => `/api/v1${base()}/barrage-knowledge/content`)
const formatSize = size => `${Math.max(1, Math.ceil((size || 0) / 1024))} KB`
const liveRunning = computed(() => ['connecting', 'watching'].includes(live.value?.status))
const liveReady = computed(() => live.value?.ready === true)
const playbackChoiceAvailable = computed(() => props.outputTarget === 'browser' || robotSentenceInsertion.value === true)
const playbackMode = computed(() => playbackChoiceAvailable.value ? playbackSaving.value || (program.value?.barragePlaybackMode === 'interrupt' ? 'interrupt' : 'sequential') : 'sequential')
const playbackDisabled = computed(() => !program.value || loading.value || busy.value || liveBusy.value || liveRunning.value)
const playbackRadioName = computed(() => `barrage-playback-${props.tenantId || 'own'}-${props.room?.id || ''}`)
const nonInsertable = computed(() => program.value?.stationarySpeech?.nonInsertable || [])
const interruptBlocked = computed(() => nonInsertable.value.length > 0)
const interruptBlockedHint = computed(() => `所选定点音频有 ${nonInsertable.value.length} 首没有可插入位置（${nonInsertable.value.slice(0, 2).map(item => item.name).join('、')}${nonInsertable.value.length > 2 ? ' 等' : ''}），已停用句末插播。`)
const playbackHint = computed(() => playbackSaving.value ? '正在保存…' : liveRunning.value || liveBusy.value ? '关闭弹幕回复后可修改'
  : loading.value ? '正在读取…'
  : interruptBlocked.value ? interruptBlockedHint.value
  : playbackMode.value === 'interrupt' ? '回复就绪后，讲完当前句再插播。无句末标记的音频会等到整段结束。' : '当前讲解结束后回复')
const liveSwitchText = computed(() => liveBusy.value ? liveAction.value === 'stop' ? '正在关闭…' : '正在检查并启动…' : live.value?.status === 'connecting' ? '正在连接…' : liveReady.value ? '弹幕回复已开启' : '弹幕回复已关闭')
const liveStatus = computed(() => live.value && !live.value.enabled ? '弹幕服务待启用' : ({ connecting: '正在连接弹幕', watching: '正在收听弹幕',
  stopped: '尚未开始', disconnected: '弹幕连接已中断', unavailable: '暂时无法收听弹幕' })[live.value?.status] || '尚未开始')
// Silence has two very different causes: nobody commented, or comments were dropped.
// Show the counts so the operator does not have to guess which one it is.
const silenceText = computed(() => {
  const seconds = live.value?.silenceSeconds
  return Number.isInteger(seconds) && seconds >= 30 ? `已连上，但 ${seconds} 秒无新弹幕` : ''
})
const activityText = computed(() => {
  const a = live.value?.activity
  if (!a || (!a.received && !a.handled)) return ''
  const parts = [`已收到 ${a.received} 条`]
  if (a.handled) parts.push(`已回复 ${a.handled} 条`)
  if (a.skippedLevel) parts.push(`未达等级 ${a.skippedLevel} 条`)
  if (a.missingLevel) parts.push(`未取得等级 ${a.missingLevel} 条`)
  if (a.noise) parts.push(`问候或无实质内容 ${a.noise} 条`)
  if (a.duplicateText) parts.push(`重复内容 ${a.duplicateText} 条`)
  if (a.notSelected) parts.push(`超出回复名额 ${a.notSelected} 条`)
  if (a.filtered) parts.push(`内容过滤 ${a.filtered} 条`)
  if (a.skippedBusy) parts.push(`播放繁忙 ${a.skippedBusy} 条`)
  if (a.stopped) parts.push(`播放中止 ${a.stopped} 条`)
  if (a.abandoned) parts.push(`回复取消 ${a.abandoned} 条`)
  if (a.skippedWindow) parts.push(`超出本轮容量或时限 ${a.skippedWindow} 条`)
  if (a.rankFailures) parts.push(`资料匹配失败 ${a.rankFailures} 条`)
  if (a.failed) parts.push(`失败 ${a.failed} 条`)
  return parts.join(' · ')
})
let liveTimer

async function refreshLive(e = epoch) {
  if (!props.room?.id) return
  const read = ++liveRead
  const [barrageResult, playbackResult] = await Promise.allSettled([
    api(base() + '/barrage'),
    props.outputTarget === 'robot' ? api(base() + '/playback') : Promise.resolve(null),
  ])
  if (e !== epoch || read !== liveRead) return
  robotSentenceInsertion.value = props.outputTarget === 'robot' && playbackResult.status === 'fulfilled' && playbackResult.value?.capabilities?.sentenceInsertion === true
  if (barrageResult.status === 'fulfilled') live.value = barrageResult.value
  else if (barrageResult.reason?.name !== 'AbortError') liveError.value = barrageResult.reason?.message || '暂时无法读取弹幕状态。'
}
watch(() => live.value?.recap?.sessionId, () => {
  report.value = null
  recapError.value = ''
  recapBusy.value = false
}, {flush:'sync'})
async function recapAction(discard = false) {
  const id = live.value?.recap?.sessionId
  if (!id || recapBusy.value) return
  const e = epoch
  const current = () => e === epoch && live.value?.recap?.sessionId === id
  recapBusy.value = true
  recapError.value = ''
  try {
    const data = await api(base() + '/barrage/recap' + (discard ? '/discard' : ''), {method:'POST',body:{sessionId:id}})
    if (!current()) return
    if (discard) { liveRead++; live.value = {...live.value, recap:null} }
    else report.value = data
  } catch (err) {
    if (current()) {
      recapError.value = err.message
      if (err.status === 410) await refreshLive(e)
    }
  } finally { if (current()) recapBusy.value = false }
}

async function switchLive() {
  if (liveBusy.value || busy.value || !props.room?.id || (!liveRunning.value && props.outputTarget === 'browser' && !props.browserReady)) return
  const e = epoch
  liveAction.value = liveRunning.value ? 'stop' : 'start'
  liveBusy.value = true
  liveError.value = ''
  try {
    await api(base() + `/barrage/${liveRunning.value ? 'stop' : 'start'}`,
      { method: 'POST', body: liveRunning.value ? {sessionId:live.value.sessionId} : {} })
    await refreshLive(e)
  } catch (err) { if (e === epoch && err.name !== 'AbortError') liveError.value = err.message }
  finally { if (e === epoch) { liveBusy.value = false; liveAction.value = '' } }
}

async function load() {
  const e = ++epoch
  controller?.abort()
  controller = new AbortController()
  if (playbackSaving.value) busy.value = false
  playbackSaving.value = ''
  playbackError.value = ''
  program.value = null
  rules.value = []
  error.value = ''
  notice.value = ''
  if (!props.room) return
  loading.value = true
  try {
    const [data, status] = await Promise.all([
      api(base() + '/program', { signal: controller.signal }),
      props.tenantId ? Promise.resolve({ prompts: [] }) : api(`/rooms/${props.room.id}/prompt-status`, { signal: controller.signal }),
    ])
    if (e !== epoch) return
    program.value = data.program
    rules.value = (status.prompts || []).filter(item => String(item.kind).startsWith('barrage'))
  } catch (err) { if (e === epoch && err.name !== 'AbortError') error.value = err.message }
  finally { if (e === epoch) loading.value = false }
}
watch(() => `${props.tenantId || ''}/${props.room?.id || ''}`, load, { immediate: true })
watch(() => `${props.tenantId || ''}/${props.room?.id || ''}`, id => {
  clearInterval(liveTimer)
  robotSentenceInsertion.value = false
  live.value = null
  liveBusy.value = false
  liveAction.value = ''
  liveError.value = ''
  if (!props.room?.id) return
  refreshLive()
  liveTimer = setInterval(() => { if (document.visibilityState === 'visible') refreshLive() }, 5000)
}, { immediate: true })
watch(() => props.outputTarget, () => {
  robotSentenceInsertion.value = false
  refreshLive()
})
onBeforeUnmount(() => { epoch++; controller?.abort(); clearInterval(liveTimer) })

async function setPlaybackMode(value) {
  if (!playbackChoiceAvailable.value || playbackDisabled.value || playbackMode.value === value) return
  const e = epoch
  const path = base() + '/program'
  const requestController = controller
  const current = () => e === epoch && controller === requestController && props.room?.id && path === base() + '/program'
  const revision = program.value.revision
  playbackSaving.value = value
  playbackError.value = ''
  busy.value = true
  try {
    const result = await api(path, { method: 'PUT', body: { revision, barragePlaybackMode: value }, signal: requestController.signal })
    if (current()) program.value = result.program
  } catch (err) {
    if (current() && err.name !== 'AbortError') playbackError.value = err.message
  } finally {
    if (current()) { playbackSaving.value = ''; busy.value = false }
  }
}

async function upload(event) {
  const selected = event.target.files?.[0]
  event.target.value = ''
  if (!selected || !program.value || busy.value || liveRunning.value) return
  if (!/\.(txt|docx)$/i.test(selected.name) || selected.size < 1 || selected.size > 2 * 1024 * 1024) {
    error.value = '请选择不超过 2 MB 的 .txt 或 .docx 文件。'
    return
  }
  busy.value = true; error.value = ''; notice.value = ''
  try {
    const latest = (await api(base() + '/program')).program
    if (latest.barrageKnowledgeSource !== program.value.barrageKnowledgeSource || latest.barrageKnowledgeFile?.id !== program.value.barrageKnowledgeFile?.id) throw new Error('弹幕资料已在其他页面更新，请重新读取后再上传。')
    const data = new FormData(); data.append('file', selected)
    const result = await api(base() + `/barrage-knowledge?revision=${latest.revision}`, { method: 'POST', formData: data })
    program.value = result.program
    notice.value = '弹幕回答资料已更新；只有本直播间可使用。'
  } catch (err) { if (err.name !== 'AbortError') error.value = err.message }
  finally { busy.value = false }
}
async function remove() {
  if (!program.value || !file.value || busy.value || liveRunning.value || !window.confirm('移除这份弹幕回答资料？')) return
  busy.value = true; error.value = ''; notice.value = ''
  try {
    const latest = (await api(base() + '/program')).program
    if (latest.barrageKnowledgeFile?.id !== program.value.barrageKnowledgeFile?.id) throw new Error('弹幕资料已在其他页面更新，请重新读取后再移除。')
    const result = await api(base() + '/barrage-knowledge', { method: 'DELETE', body: { revision: latest.revision } })
    program.value = result.program
    notice.value = '弹幕回答资料已移除。'
  } catch (err) { if (err.name !== 'AbortError') error.value = err.message }
  finally { busy.value = false }
}
async function setNamed(value) {
  if (!program.value || busy.value || liveRunning.value || (program.value.barrageNamed !== false) === value) return
  busy.value = true; error.value = ''; notice.value = ''
  try {
    const latest = (await api(base() + '/program')).program
    const result = await api(base() + '/program', { method: 'PUT', body: { revision: latest.revision, barrageNamed: value } })
    program.value = result.program
    notice.value = value ? '已改为带称呼回复：会先称呼观众再回答。' : '已改为不带称呼回复：直接回答，不念昵称。'
  } catch (err) { if (err.name !== 'AbortError') error.value = err.message }
  finally { busy.value = false }
}
async function saveReplyRules(value) {
  if (!program.value || busy.value || liveRunning.value) return
  busy.value = true; error.value = ''; notice.value = ''
  try {
    const result = await api(base()+'/program',{method:'PUT',body:{revision:program.value.revision,barrageReplyRules:value}})
    program.value = result.program
    notice.value = '弹幕回复设置已保存。'
  } catch (err) { error.value = err.message }
  finally { busy.value = false }
}
</script>

<template>
  <section class="barrage-section" :class="{'feature-active':liveReady,'feature-preparing':live?.status==='connecting'||(liveBusy&&liveAction==='start')}" aria-label="弹幕功能"><div class="barrage-heading"><div><div class="eyebrow">ROOM FEATURE · INDEPENDENT</div><h2>弹幕</h2><p>收听观众弹幕，按本间资料回复。</p></div><button class="feature-toggle" type="button" role="switch" :aria-checked="liveReady" :aria-label="liveReady?'关闭弹幕回复':liveRunning?'取消开启弹幕回复':'开启弹幕回复'" :disabled="liveBusy || busy || (!liveRunning && outputTarget==='browser' && !browserReady)" @click="switchLive"><span class="feature-toggle-label">{{liveSwitchText}}</span><span class="feature-toggle-track" :class="{active:liveReady,pending:live?.status==='connecting'}"><span/></span></button></div>
    <section class="panel barrage-source-card"><div class="panel-head"><span class="panel-kicker">弹幕来源</span><Icon name="live" :size="19" /></div><p class="muted">支持抖音、快手直播间。</p><h3>{{ room?.liveUrl ? '已保存直播间链接' : '尚未设置直播链接' }}</h3><p v-if="room?.liveUrl" class="muted break-all">{{room.liveUrl}}</p><p class="muted">{{ outputTarget==='browser'&&!browserReady?'请先点击“在此设备播放”。':live?.detail || `${liveStatus}。声音从${outputTarget==='browser'?'当前设备':'机器人'}播出。` }}</p><p v-if="live?.lastPlaybackStatus==='failed'" class="helper" role="status">刚才一条弹幕未能播出，仍在收听新弹幕。</p><p v-if="silenceText" class="helper" role="status">{{ silenceText }}</p><p v-if="activityText" class="helper" role="status">{{ activityText }}</p><p class="helper">只回复开启之后的新弹幕；页面打开时已经显示的旧弹幕不会补播。</p><p v-if="liveError" class="form-error" role="alert">{{ liveError }}</p><div class="barrage-live-actions"><button v-if="!tenantId||allowRoomEdit" class="text-button" :disabled="liveRunning" @click="emit('edit-room')">{{ room?.liveUrl ? '修改链接' : '添加链接' }} <Icon name="arrow" :size="15" /></button><span v-if="liveRunning && outputTarget!=='browser'" class="helper">关闭弹幕回复后可修改</span></div>
      <div v-if="playbackChoiceAvailable" class="barrage-playback-choice">
        <fieldset :disabled="playbackDisabled" :aria-busy="Boolean(playbackSaving)">
          <legend>回复播放</legend>
          <div class="barrage-playback-segments">
            <label :class="{selected:playbackMode==='sequential'}">
              <input type="radio" :name="playbackRadioName" value="sequential" :checked="playbackMode==='sequential'" @change="setPlaybackMode('sequential')" />
              <span>顺序播放</span>
            </label>
            <label :class="{selected:playbackMode==='interrupt',disabled:interruptBlocked}">
              <input type="radio" :name="playbackRadioName" value="interrupt" :checked="playbackMode==='interrupt'" :disabled="interruptBlocked" @change="setPlaybackMode('interrupt')" />
              <span>句末插播</span>
            </label>
          </div>
        </fieldset>
        <p class="helper" role="status">{{ playbackHint }}</p>
        <p v-if="playbackError" class="form-error" role="alert">{{ playbackError }} <button class="text-button" :disabled="busy || liveBusy || liveRunning" @click="load">重新读取</button></p>
      </div>
    </section>

    <section class="panel barrage-knowledge-card"><div class="panel-head"><span class="panel-kicker">回答资料</span><Icon name="book" :size="18" /></div><h3>上传本间的回答依据</h3><p class="muted">支持 .txt、.docx。资料仅用于本直播间。</p><p v-if="error" class="form-error" role="alert">{{error}} <button class="text-button" :disabled="busy" @click="load">重新读取</button></p><p v-if="notice" class="settings-notice" role="status">{{notice}}</p><p v-if="loading" class="inline-loading">正在读取资料…</p>
      <template v-else-if="program"><div v-if="file" class="barrage-file"><Icon name="book" :size="18" /><span><strong>{{file.name}}</strong><small>{{formatSize(file.size)}} · 当前回答资料</small></span><button class="icon-button" :disabled="busy||liveRunning" aria-label="移除弹幕回答资料" @click="remove"><Icon name="trash" :size="16" /></button></div><p v-else-if="program.hasLegacyBarrageKnowledge" class="helper">旧版文字资料已保留，仍可作为回答依据。上传文件后将使用文件资料。</p><p v-else class="helper">尚无回答资料；模型不会猜测商品或业务事实。</p><input ref="fileInput" class="visually-hidden" type="file" accept=".txt,.docx,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document" aria-label="选择弹幕回答资料文件" :disabled="liveRunning" @change="upload"/><div class="barrage-document-actions"><button class="button secondary" :disabled="busy||liveRunning" @click="fileInput?.click()">{{busy?'正在处理…':file?'替换文件':'上传文件'}}</button><a v-if="file" class="text-button" :href="documentUrl" :download="file.name">下载原文件</a></div></template>
    </section>

    <BarrageReplyRules v-if="program" :rules="program.barrageReplyRules" :levels="program.levels" :platform-label="program.platformLabel" :disabled="liveRunning || liveBusy" :saving="busy" @save="saveReplyRules" />
    <BarrageRecap v-if="live?.recap" :key="live.recap.sessionId" :offer="live.recap" :room-name="room?.name" :started-at="live.startedAt" :report="report" :error="recapError" :busy="recapBusy" @generate="recapAction(false)" @discard="recapAction(true)" @saved="recapAction(true)" />
    <section class="panel barrage-rules-card"><div class="panel-head"><span class="panel-kicker">回复规则</span><Icon name="shield" :size="18" /></div><h3>由喵飞维护表达规则</h3><p class="muted">您维护回答资料；喵飞维护回复方式。</p><div v-if="program" class="barrage-named-choice" role="group" aria-label="弹幕回复称呼方式"><span class="soft-label">称呼方式</span><button type="button" class="button" :class="program.barrageNamed!==false?'primary':'secondary'" :aria-pressed="program.barrageNamed!==false" :disabled="busy||liveRunning" @click="setNamed(true)">带称呼</button><button type="button" class="button" :class="program.barrageNamed===false?'primary':'secondary'" :aria-pressed="program.barrageNamed===false" :disabled="busy||liveRunning" @click="setNamed(false)">不带称呼</button><span class="helper">{{ program.barrageNamed!==false ? '先称呼观众再回答，昵称会自动净化。' : '直接回答，不朗读观众昵称。' }}</span></div><div v-if="rules.length" class="barrage-rule-list"><span v-for="rule in rules" :key="rule.kind" class="soft-label">{{rule.label}} · {{rule.mode==='custom'?'客户专属':'统一默认'}}</span></div></section>

  </section>
</template>

<style scoped>
.barrage-playback-choice{margin-top:18px;padding-top:16px;border-top:1px solid #eceef2}
.barrage-playback-choice fieldset{display:flex;align-items:center;flex-wrap:wrap;gap:10px 16px;min-width:0}
.barrage-playback-choice legend{float:left;margin:0;padding:0;font-size:11px;font-weight:500;color:#727782;line-height:50px}
.barrage-playback-segments{display:flex;flex-wrap:wrap;gap:3px;padding:3px;border-radius:15px;background:#f1f2f5;max-width:100%}
.barrage-playback-segments label{position:relative;display:flex;align-items:center;justify-content:center;flex:1;min-width:96px;min-height:44px;padding:10px 15px;border-radius:12px;color:#7a808a;font-size:11px;line-height:1.5;cursor:pointer;transition:background .16s,color .16s,box-shadow .16s}
.barrage-playback-segments label.selected{background:#fff;color:#343b47;box-shadow:0 1px 5px #2631480d;font-weight:550}
.barrage-playback-segments input{position:absolute;width:1px;height:1px;margin:0;padding:0;border:0;opacity:0;box-shadow:none}
.barrage-playback-segments label:has(input:focus-visible){outline:3px solid #7cb9f7;outline-offset:2px}
.barrage-playback-choice fieldset:disabled label{cursor:not-allowed;color:#969ba3}
.barrage-playback-choice fieldset:disabled label.selected{background:#ffffffad}
.barrage-playback-choice .helper{margin-top:8px;font-size:11px;color:#8b929e}
.barrage-playback-choice .form-error{margin-bottom:0}
@media(max-width:400px){.barrage-playback-choice legend{line-height:1.8;float:none;margin-bottom:8px}.barrage-playback-segments{width:100%}}
</style>
