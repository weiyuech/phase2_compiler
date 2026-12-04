<script setup>
import { computed, ref, watch, onBeforeUnmount } from 'vue'
import { api } from '../api.js'

const props = defineProps({ room: Object, tenantId: String, disabled: Boolean, inline: Boolean, scope: { type: String, default: 'active' } })
const workflow = ref(['stationary','transit','manual'].includes(props.scope) ? props.scope : 'barrage')
const input = ref(''), knowledge = ref(''), nickname = ref(''), named = ref(false)
const busy = ref(false), error = ref(''), result = ref(null), audioUrl = ref(''), audioPlayer = ref(null)
const stageLabels = { passed: '完成', failed: '失败', skipped: '未执行', pending: '等待' }
const failedStage = computed(() => result.value?.stages?.find(stage => stage.status === 'failed'))
const failureName = computed(() => ({ filter: 'LLM 弹幕过滤', reply: 'LLM 回复', rewrite: 'LLM 改写', tts: 'TTS 语音合成', playback: '音频读取' }[failedStage.value?.key] || failedStage.value?.label || '测试'))
const resultTitle = computed(() => {
  if (failedStage.value) return `${failureName.value}失败`
  if (result.value?.status === 'filtered') return '已过滤，无需回复'
  if (result.value?.status === 'completed') return result.value.route === 'mp3' ? '音频可试听' : '试听已生成'
  return '测试未完成'
})
const workflowLabel = computed(() => ({ barrage:'弹幕回复',stationary:'定点讲解',transit:'过渡内容',manual:'手动播报' }[workflow.value]))
let controller, epoch = 0
const base = () => props.tenantId ? `/admin/customers/${encodeURIComponent(props.tenantId)}/sets/${encodeURIComponent(props.room.id)}` : `/rooms/${encodeURIComponent(props.room.id)}`
function clearPreview() {
  audioPlayer.value?.pause()
  if (audioUrl.value) URL.revokeObjectURL(audioUrl.value)
  audioUrl.value = ''; result.value = null
}
function stop() { epoch++; controller?.abort(); busy.value = false; clearPreview() }
watch(() => `${props.tenantId || ''}/${props.room?.id || ''}`, () => { stop(); error.value = ''; input.value = ''; knowledge.value = ''; nickname.value = '' })
watch([input, knowledge, nickname, named, workflow], () => { if (!busy.value) clearPreview() })
watch(() => props.disabled, value => { if (value) stop() })
async function run() {
  if (busy.value || props.disabled || !props.room) return
  stop(); error.value = ''; busy.value = true; controller = new AbortController(); const e = epoch
  try {
    const data = await api(base() + '/function-tests', { method: 'POST', signal: controller.signal,
      body: { simulation: true, context: 'configuration', knowledge: knowledge.value, workflow: workflow.value, text: input.value, nickname: nickname.value, named: named.value } })
    if (e !== epoch) return
    const { audio, ...preview } = data
    result.value = preview
    if (audio?.base64) {
      const bytes = Uint8Array.from(atob(audio.base64), char => char.charCodeAt(0))
      audioUrl.value = URL.createObjectURL(new Blob([bytes], { type: audio.mime || 'audio/mpeg' }))
    }
  } catch (err) { if (e === epoch && err.name !== 'AbortError') error.value = err.message }
  finally { if (e === epoch) busy.value = false }
}
onBeforeUnmount(stop)
</script>

<template>
  <section :class="['function-tests', {'function-tests-inline':inline,'panel':!inline}]" :aria-label="'测试'+workflowLabel">
    <form @submit.prevent="run"><fieldset :disabled="busy || disabled">
      <label v-if="scope==='active'" class="field"><span>测试功能</span><select v-model="workflow"><option value="barrage">弹幕回复</option><option value="stationary">定点讲解</option></select></label>
      <label v-if="scope==='transit'" class="field function-workflow-choice"><span>测试方式</span><select v-model="workflow"><option value="transit">过渡 · 改写后播报</option><option value="manual">手动 · 直接播报</option></select></label>
      <label v-if="workflow==='transit'||workflow==='manual'" class="field"><span>{{workflow==='transit'?'过渡原文':'手动播报内容'}}</span><textarea v-model="input" rows="2" maxlength="2000" required :placeholder="workflow==='transit'?'例如：接下来带大家看看另一款产品。':'输入需要直接生成语音的内容'"/></label>
      <label v-if="workflow==='stationary'" class="field"><span>试读一段定点资料</span><textarea v-model="input" rows="3" maxlength="2000" required placeholder="输入一小段讲解资料，测试改写和语音效果"/></label>
      <template v-if="workflow==='barrage'"><label class="field"><span>试发一条弹幕</span><textarea v-model="input" rows="2" maxlength="2000" required placeholder="例如：可以介绍一下这个产品吗？"/></label><label class="field"><span>本次回答依据 <small>可选</small></span><textarea v-model="knowledge" rows="2" maxlength="2000" placeholder="例如：这款产品有黑色和白色两种款式。"/></label><details class="function-test-options"><summary>称呼设置</summary><label class="field"><span>观众昵称（可选）</span><input v-model="nickname" maxlength="100"/></label><label class="function-named"><input v-model="named" type="checkbox"/>使用带称呼回复规则</label></details></template>
    </fieldset>
    <div class="function-actions"><button class="button secondary" :disabled="busy || disabled">{{busy?'准备试听…':'测试并试听'}}</button><button v-if="busy" type="button" class="text-button" @click="stop">取消</button></div>
    <p v-if="disabled" class="helper">保存设置后即可试听。</p>
    </form>
    <p v-if="error" class="form-error" role="alert"><strong>测试请求未完成</strong> · {{error}}</p>
    <div v-if="result" :class="['function-result', { 'is-success':result.status==='completed'||result.status==='filtered', 'is-failed':!!failedStage }]" aria-live="polite">
      <p class="function-result-summary"><strong>{{resultTitle}}</strong></p>
      <p v-if="failedStage?.message" class="form-error">{{failedStage.message}}</p>
      <p v-if="result.status==='filtered'" class="helper">本次未调用回复与语音服务。</p>
      <div v-if="audioUrl" class="function-audio"><audio ref="audioPlayer" :src="audioUrl" controls preload="none" aria-label="测试音频试听"/></div>
      <details class="function-result-details"><summary>查看详情</summary><p v-if="result.text" class="function-generated-text">{{result.text}}</p><ul class="function-stages"><li v-for="stage in result.stages || []" :key="stage.key" :class="stage.status"><span class="function-stage-dot" aria-hidden="true"></span><span>{{stage.label}} · {{stageLabels[stage.status] || stage.status}}<small v-if="stage.message">{{stage.message}}</small></span></li></ul></details>
    </div>
  </section>
</template>
