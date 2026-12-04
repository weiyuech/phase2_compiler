<script setup>
import {computed,ref,reactive,watch,onBeforeUnmount} from 'vue'
import {api} from '../api.js'
import Dialog from './Dialog.vue'
import FunctionTests from './FunctionTests.vue'
import CustomerPrompts from './CustomerPrompts.vue'
const props=defineProps({room:Object,tenantId:String,customerName:String,internal:Boolean,editable:Boolean,resetting:Boolean,active:{type:Boolean,default:true},group:{type:String,required:true}})
const emit=defineEmits(['changed','loaded'])
const groups=[{key:'barrage',name:'弹幕',number:'01',note:'试发一条弹幕，试听回复。'},{key:'transit',name:'过渡·手动',number:'02',note:'试听过渡讲述或临时播报。'},{key:'cruise',name:'定点·巡游',number:'03',note:'试听定点讲解。定点与巡游共用这组模型与语音。'}]
const promptDirty=ref(false),promptBusy=ref(true),promptRevision=ref(0)
function promptSaved(){promptRevision.value++;emit('changed')}
const groupInfo=computed(()=>groups.find(g=>g.key===props.group))
const fields=[['doubaoKey','豆包 API Key'],['deepseekKey','DeepSeek 官方 API Key'],['deepseekArkKey','DeepSeek 方舟 API Key'],['qwenKey','千问 API Key'],['ttsKey','TTS API Key']]
const blank=()=>({provider:'doubao',model:'',voice:'',fallbackProvider:'none',fallbackModel:'',deepseekPlatform:'official',connectionOptions:{ttsCluster:'volcano_tts',ttsResourceId:'seed-tts-1.0',ttsTimeoutMs:30000,llmTimeoutMs:8000,llmMaxTokens:4096}})
const kind=computed(()=>props.group),service=ref(null),profiles=ref([]),form=reactive(blank()),secrets=reactive({}),configured=ref({}),revision=ref(0),busy=ref(false),loading=ref(false),error=ref(''),notice=ref(''),dirty=ref(false),clearTarget=ref(''),revealed=ref({})
let epoch=0,controller,revealTimer
function hideRevealed(){clearTimeout(revealTimer);revealed.value={}}
function base(){return props.tenantId?`/admin/customers/${encodeURIComponent(props.tenantId)}/sets/${encodeURIComponent(props.room.id)}`:`/rooms/${encodeURIComponent(props.room.id)}`}
function clearSecrets(){hideRevealed();clearTarget.value='';for(const [k]of fields)secrets[k]='';configured.value={}}
function apply(){const row=profiles.value.find(p=>p.kind===kind.value);Object.assign(form,blank());if(row)for(const k of Object.keys(blank()))if(row[k]!==undefined)form[k]=JSON.parse(JSON.stringify(row[k]));clearSecrets();configured.value=row?.configured??{};revision.value=row?.revision??0;dirty.value=false;emit('loaded',{kind:kind.value,revision:revision.value})}
async function load(){const e=++epoch;controller?.abort();controller=new AbortController();clearSecrets();profiles.value=[];service.value=null;Object.assign(form,blank());dirty.value=false;loading.value=false;error.value='';if(!props.editable)return;loading.value=true;try{let r=await api(base()+'/configuration',{signal:controller.signal});if(e!==epoch)return;profiles.value=r.groups;service.value=r.service;apply()}catch(err){if(e===epoch&&err.name!=='AbortError')error.value=err.message}finally{if(e===epoch)loading.value=false}}
watch(()=>`${props.tenantId??''}/${props.room.id}/${props.group}/${props.editable}`,()=>{notice.value='';load()},{immediate:true})
watch(()=>props.active,value=>{if(!value){hideRevealed();clearTarget.value=''}})
function canLeave(){return !dirty.value||window.confirm('当前有未保存的修改，是否放弃并切换？')}
async function save(){if(!props.editable||props.resetting)return;busy.value=true;error.value='';notice.value='';const e=epoch;try{const patch={};for(const[k]of fields)if(secrets[k]?.trim())patch[k]=secrets[k].trim()
 await api(base()+'/configuration/'+kind.value,{method:'PUT',signal:controller.signal,body:{revision:revision.value,profile:form,credentials:patch}})
 if(e!==epoch)return;clearSecrets();dirty.value=false;await load();notice.value='已保存，可以测试。';emit('changed')
 }catch(err){if(e===epoch&&err.name!=='AbortError')error.value=err.message}finally{busy.value=false}}
async function reveal(){
 if(!props.editable||props.resetting)return
 busy.value=true;error.value='';const e=epoch
 try{const result=await api(base()+'/configuration/'+kind.value+'/reveal',{method:'POST',signal:controller.signal,body:{}})
 if(e!==epoch)return;revealed.value=result.credentials;revealTimer=setTimeout(hideRevealed,60000)
 }catch(err){if(e===epoch&&err.name!=='AbortError')error.value=err.message}finally{busy.value=false}
}
async function clearKey(){
 const key=clearTarget.value
 if(!props.editable||props.resetting||!key||busy.value||!configured.value[key])return
 const e=epoch;busy.value=true;error.value='';notice.value=''
 try{
  const result=await api(base()+'/configuration/'+kind.value+'/credentials/'+encodeURIComponent(key),{method:'DELETE',signal:controller.signal,body:{revision:revision.value}})
  if(e!==epoch)return
  configured.value=result.configured
  revision.value=result.revision
  emit('loaded',{kind:kind.value,revision:revision.value})
  secrets[key]=''
  hideRevealed()
  profiles.value=profiles.value.map(p=>p.kind===kind.value?{...p,revision:result.revision,configured:result.configured,ready:Boolean(p.model&&result.configured[p.provider==='deepseek'&&p.deepseekPlatform==='ark'?'deepseekArkKey':`${p.provider}Key`])}:p)
  clearTarget.value=''
  notice.value='密钥已清空。'
  emit('changed')
 }catch(err){if(e===epoch&&err.name!=='AbortError')error.value=err.message}
 finally{busy.value=false}
}
async function clearGroup(){
 if(!props.editable||busy.value||props.resetting)return
 const e=epoch;busy.value=true;error.value='';notice.value=''
 try{
  await api(base()+'/configuration/'+kind.value,{method:'DELETE',signal:controller.signal,body:{revision:revision.value}})
  if(e!==epoch)return
  await load();notice.value='本组配置已清空。';emit('changed')
 }catch(err){if(e===epoch&&err.name!=='AbortError')error.value=err.message}
 finally{busy.value=false}
}
onBeforeUnmount(()=>{epoch++;controller?.abort();clearSecrets()})
</script>
<template>
<article class="connection-group" :aria-label="groupInfo.name+'配置'">
 <header class="connection-group-heading"><div><span class="connection-group-number">{{groupInfo.number}}</span><h3>{{groupInfo.name}}</h3><p>{{groupInfo.note}}</p></div><span v-if="editable" class="soft-label">{{profiles.find(p=>p.kind===kind)?.ready?'已填写':'待配置'}}</span></header>
 <p v-if="error" role="alert" class="error-banner">{{error}} <button class="text-button" :disabled="busy" @click="canLeave()&&load()">重新读取</button></p><p v-if="notice" role="status" class="settings-notice">{{notice}}</p>
 <div v-if="loading" class="inline-loading">正在读取配置…</div>
 <template v-else>
 <template v-if="editable&&service">
 <form class="connection-group-form" @submit.prevent="save" @input="dirty=true" @change="dirty=true"><fieldset :disabled="busy||resetting"><legend>模型</legend>
 <div class="form-grid"><label class="field"><span>服务商</span><select v-model="form.provider"><option value="doubao">豆包 · 火山方舟</option><option value="deepseek">DeepSeek</option><option value="qwen">千问 · 现有接入</option></select></label><label class="field"><span>模型 ID</span><input v-model="form.model" maxlength="120" placeholder="填写此间使用的模型 ID"/></label></div>
 <label v-if="form.provider==='deepseek'||form.fallbackProvider==='deepseek'" class="field"><span>DeepSeek 接入平台</span><select v-model="form.deepseekPlatform"><option value="official">DeepSeek 官方</option><option value="ark">火山方舟</option></select></label>
 <p v-if="form.provider==='qwen'||form.fallbackProvider==='qwen'" class="helper">千问沿用既有第三方接口 maas.qianwenaiapi.com，并非阿里官方接口。服务地址固定。</p>
<details class="advanced-options"><summary>备用模型与高级参数</summary> <div class="form-grid"><label class="field"><span>备用服务商</span><select v-model="form.fallbackProvider"><option value="none">不使用备用</option><option value="doubao">豆包</option><option value="deepseek">DeepSeek</option><option value="qwen">千问</option></select></label><label class="field"><span>备用模型 ID</span><input v-model="form.fallbackModel" maxlength="120" :disabled="form.fallbackProvider==='none'"/></label></div>
 <div class="form-grid"><label class="field"><span>LLM 超时（毫秒）</span><input v-model.number="form.connectionOptions.llmTimeoutMs" type="number" min="1000" max="120000" required/></label><label class="field"><span>最大输出 tokens</span><input v-model.number="form.connectionOptions.llmMaxTokens" type="number" min="64" max="16384" required/></label></div></details></fieldset>
 <fieldset :disabled="busy||resetting"><legend>语音 · 火山引擎</legend><label class="field"><span>TTS 音色 ID</span><input v-model="form.voice" maxlength="120"/></label><details class="advanced-options"><summary>高级参数</summary><div class="form-grid"><label class="field"><span>TTS Cluster</span><input v-model="form.connectionOptions.ttsCluster" maxlength="120"/></label><label class="field"><span>TTS Resource ID</span><input v-model="form.connectionOptions.ttsResourceId" maxlength="120"/></label></div><label class="field"><span>TTS 基础超时（毫秒）</span><input v-model.number="form.connectionOptions.ttsTimeoutMs" type="number" min="1000" max="120000" required/></label></details></fieldset>
 <fieldset :disabled="busy||resetting" class="credentials-section"><legend>服务密钥</legend><p class="helper">留空保留已有密钥；清空只影响所选一项。</p><details class="credential-edit"><summary>填写或更新密钥</summary><div class="credentials-fields"><div v-for="[key,label] in fields" :key="key" class="delivery-secret"><label class="field"><span>{{label}} <small>{{configured[key]?'已保存':'未填写'}}</small></span><input v-model="secrets[key]" type="password" autocomplete="new-password" maxlength="4096" :placeholder="configured[key]?'留空保留已有值':'输入凭据'"/></label><button v-if="configured[key]" type="button" class="delivery-clear-key" :aria-label="`清空${label}`" @click="clearTarget=key">清空</button></div></div></details></fieldset>
<div class="settings-save"><button type="button" class="button danger" :disabled="busy||resetting" @click="clearTarget='group'">清空本组配置</button><span class="muted">{{dirty?'有未保存的修改':'已保存的设置'}}</span><button class="button primary" :disabled="busy||resetting">{{busy?'正在处理…':'保存设置'}}</button></div></form>
 <details v-if="service&&!loading" class="credential-reveal"><summary>查看已保存的密钥</summary><p class="helper">显示一分钟后自动隐藏。</p><button v-if="!Object.keys(revealed).length" type="button" class="button secondary" :disabled="busy||dirty" @click="reveal">显示密钥</button><template v-else><div v-for="[key,label] in fields.filter(([key])=>revealed[key])" :key="key" class="field"><span>{{label}}</span><input :value="revealed[key]" type="text" readonly autocomplete="off" spellcheck="false"/></div><button type="button" class="button secondary" @click="hideRevealed">立即隐藏</button></template></details>
 </template>
 <p v-else-if="!editable" class="helper">编辑提示词，试听效果。</p>
 <CustomerPrompts :tenant-id="tenantId" :service-group="kind" :disabled="resetting" @dirty="promptDirty=$event" @busy="promptBusy=$event" @saved="promptSaved" />
 <FunctionTests :key="`${tenantId||'customer'}/${room.id}/${kind}/${revision}/${promptRevision}`" :room="room" :tenant-id="tenantId" :scope="kind==='cruise'?'stationary':kind" :disabled="!active||dirty||busy||resetting||promptDirty||promptBusy" inline />
 </template>
 <Dialog v-if="editable&&active&&clearTarget" :title="clearTarget==='group'?'清空本组配置？':'清空这项密钥？'" @close="!busy&&(clearTarget='')"><p>{{clearTarget==='group'?'将清空「'+groupInfo.name+'」的模型、音色、连接参数和全部密钥。仅影响当前直播间的这一组服务，清空后需要重新配置。':'清空后，这项连接将不再使用该密钥。您可以稍后重新填写。'}}</p><p v-if="error" class="form-error" role="alert">{{error}}</p><div class="dialog-actions"><button type="button" class="button secondary" :disabled="busy" @click="clearTarget=''">取消</button><button type="button" class="button danger" :disabled="busy" @click="clearTarget==='group'?clearGroup():clearKey()">{{busy?'正在清空…':'确认清空'}}</button></div></Dialog>
</article>
</template>
