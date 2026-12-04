<script>
import {reactive} from 'vue'
// Drafts survive view/room switches. They are restored only after the API confirms
// access to that tenant, and never enter storage or a different account's editor.
const accountDrafts=reactive(new Map())
</script>
<script setup>
import {computed,ref,watch,onBeforeUnmount} from 'vue'
import {api} from '../api.js'
const props=defineProps({customer:Object,tenantId:String,serviceGroup:String,disabled:Boolean})
const emit=defineEmits(['dirty','busy','saved'])
const prompts=ref([]),kind=ref(''),account=ref(''),busy=ref(false),loading=ref(true),error=ref(''),notice=ref('')
const target=computed(()=>props.tenantId||props.customer?.tenantId||'')
const available=computed(()=>prompts.value.filter(p=>!props.serviceGroup||p.service===props.serviceGroup))
const current=computed(()=>available.value.find(p=>p.kind===kind.value))
const drafts=computed(()=>accountDrafts.get(account.value))
const draft=computed(()=>drafts.value?.[kind.value])
const mode=computed(()=>draft.value?.mode??current.value?.mode??'default')
const content=computed(()=>mode.value==='default'?current.value?.defaultContent??'':draft.value?.content??current.value?.content??'')
const dirty=computed(()=>available.value.some(p=>Boolean(drafts.value?.[p.kind])))
const conflict=computed(()=>draft.value&&draft.value.revision!==current.value?.revision)
let epoch=0;const controllers=new Set()
function base(){return target.value?`/admin/customers/${encodeURIComponent(target.value)}/prompts`:'/prompts'}
async function request(path,options={}){const c=new AbortController();controllers.add(c);try{return await api(path,{...options,signal:c.signal})}finally{controllers.delete(c)}}
function update(patch){
 const p=current.value;if(!p||busy.value||props.disabled)return
 const previous=draft.value||{mode:p.mode,content:p.content,revision:p.revision,baseMode:p.mode,baseContent:p.content}
 const next={...previous,...patch}
 if(!drafts.value)accountDrafts.set(account.value,{})
 if(next.mode===next.baseMode&&(next.mode==='default'||next.content===next.baseContent))delete drafts.value[p.kind]
 else drafts.value[p.kind]=next
 notice.value=''
}
function setMode(value){update({mode:value,content:draft.value?.content??current.value?.content??''})}
async function load(){
 const e=++epoch;for(const c of controllers)c.abort()
 account.value='';prompts.value=[];loading.value=true;busy.value=false;error.value='';notice.value=''
 try{
  const r=await request(base());if(e!==epoch)return
  account.value=r.tenantId;prompts.value=r.prompts
  if(!available.value.some(p=>p.kind===kind.value))kind.value=available.value[0]?.kind||''
 }catch(err){if(e===epoch&&err.name!=='AbortError')error.value=err.message}
 finally{if(e===epoch)loading.value=false}
}
async function reload(){
 if(dirty.value&&!window.confirm('重新读取会放弃本组未保存的提示词，继续吗？'))return
 for(const p of available.value)if(drafts.value)delete drafts.value[p.kind]
 await load()
}
watch(target,load,{immediate:true,flush:'sync'})
watch(available,value=>{if(!value.some(p=>p.kind===kind.value))kind.value=value[0]?.kind||''})
watch(dirty,value=>emit('dirty',value),{immediate:true})
watch(()=>busy.value||loading.value||!prompts.value.length,value=>emit('busy',value),{immediate:true})
async function save(){
 if(busy.value||loading.value||props.disabled||!draft.value)return
 const e=epoch,k=kind.value,sent=draft.value,tenant=account.value
 busy.value=true;error.value='';notice.value=''
 try{
  const r=await request(base()+'/'+encodeURIComponent(k),{method:'PUT',body:{mode:sent.mode,content:sent.mode==='custom'?sent.content:'',revision:sent.revision}})
  if(e!==epoch)return
  prompts.value=prompts.value.map(p=>p.kind===k?r.prompt:p)
  if(accountDrafts.get(tenant)?.[k]===sent)delete accountDrafts.get(tenant)[k]
  notice.value='已保存，适用于本账号全部直播间。';emit('saved',r.prompt)
 }catch(err){if(e===epoch&&err.name!=='AbortError')error.value=err.message}
 finally{if(e===epoch)busy.value=false}
}
function beforeUnload(event){if(dirty.value){event.preventDefault();event.returnValue=''}}
window.addEventListener('beforeunload',beforeUnload)
onBeforeUnmount(()=>{epoch++;for(const c of controllers)c.abort();window.removeEventListener('beforeunload',beforeUnload)})
</script>
<template>
<section class="prompt-editor" aria-label="提示词">
 <header class="prompt-heading"><h3>提示词</h3><span>本账号全部直播间</span></header>
 <p v-if="error" class="form-error" role="alert">{{error}} <button type="button" class="text-button" :disabled="busy||disabled" @click="reload">重新读取</button></p>
 <p v-if="notice" class="settings-notice" role="status">{{notice}}</p>
 <div v-if="loading" class="inline-loading">正在读取提示词…</div>
 <form v-else-if="current" @submit.prevent="save"><fieldset :disabled="busy||disabled">
  <div class="prompt-options"><label v-if="available.length>1" class="field"><span>用途</span><select v-model="kind" aria-label="提示词用途"><option v-for="p in available" :key="p.kind" :value="p.kind">{{p.label}}{{drafts?.[p.kind]?' · 未保存':''}}</option></select></label><label class="field"><span>提示词来源</span><select :value="mode" aria-label="提示词来源" @change="setMode($event.target.value)"><option value="default">使用默认</option><option value="custom">自定义</option></select></label></div>
  <label class="field prompt-content"><span>{{current.label}}<small>{{mode==='default'?'默认提示词':'自定义提示词'}}</small></span><textarea :value="content" @input="update({content:$event.target.value})" :readonly="mode==='default'" rows="8" maxlength="32000" required spellcheck="false"/></label>
  <p v-if="conflict" class="form-error" role="alert">已保留您的草稿。提示词已在其他页面更新，请复制草稿后重新读取。</p>
  <div class="prompt-actions"><span class="muted">{{dirty?'有未保存的提示词':''}}</span><button v-if="mode==='custom'" type="button" class="text-button" @click="setMode('default')">恢复默认</button><button v-else type="button" class="text-button" @click="setMode('custom')">编辑提示词</button><button class="button primary" type="submit" :disabled="busy||!draft||conflict">{{busy?'正在保存…':'保存提示词'}}</button></div>
  <button v-if="conflict" type="button" class="text-button" @click="reload">重新读取</button>
 </fieldset></form>
</section>
</template>
<style scoped>
.prompt-editor{background:#fff;border:1px solid #e8e8ed;border-radius:16px;padding:22px;margin-top:24px}
.prompt-heading{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:22px}
.prompt-heading h3{font-size:16px;font-weight:600;letter-spacing:0}
.prompt-heading>span{font-size:12px;color:#86868d}
.prompt-options{display:flex;gap:16px;flex-wrap:wrap}.prompt-options .field{flex:1;min-width:180px}
.prompt-content textarea{font-size:13px;line-height:1.8}.prompt-content textarea[readonly]{background:#fafafa;color:#62626a}
.prompt-actions{display:flex;gap:18px;align-items:center;flex-wrap:wrap}.prompt-actions>.muted{margin-right:auto;font-size:12px}
@media(max-width:600px){.prompt-editor{padding:18px}.prompt-heading{align-items:flex-start;flex-direction:column;gap:6px}.prompt-actions{gap:12px}}
</style>
