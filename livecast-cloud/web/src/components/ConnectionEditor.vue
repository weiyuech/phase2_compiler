<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { api } from '../api.js'
import ConnectionGroup from './ConnectionGroup.vue'
import Dialog from './Dialog.vue'
const props=defineProps({room:Object,tenantId:String,customerName:String,internal:Boolean,editable:Boolean})
const emit=defineEmits(['changed'])
const canEdit=computed(()=>Boolean(props.tenantId||props.editable))
const activeGroup=ref('barrage'),generation=ref(0),revisions=ref({}),clearAllOpen=ref(false),busy=ref(false),error=ref(''),notice=ref('')
const groups=[{key:'barrage',label:'弹幕'},{key:'transit',label:'过渡·手动'},{key:'cruise',label:'定点·巡游'}]
const canClearAll=computed(()=>canEdit.value&&groups.every(group=>Number.isInteger(revisions.value[group.key]))&&!busy.value)
let epoch=0,controller
watch(()=>`${props.tenantId||''}/${props.room.id}/${canEdit.value}`,()=>{epoch++;controller?.abort();activeGroup.value='barrage';revisions.value={};clearAllOpen.value=false;busy.value=false;error.value='';notice.value=''})
function recordRevision(value){revisions.value={...revisions.value,[value.kind]:value.revision}}
async function clearAll(){
 if(!canClearAll.value)return
 const e=epoch;controller=new AbortController();busy.value=true;error.value='';notice.value=''
 const base=props.tenantId?`/admin/customers/${encodeURIComponent(props.tenantId)}/sets/${encodeURIComponent(props.room.id)}`:`/rooms/${encodeURIComponent(props.room.id)}`
 try{
  await api(base+'/configuration',{method:'DELETE',signal:controller.signal,body:{revisions:{...revisions.value}}})
  if(e!==epoch)return
  clearAllOpen.value=false;revisions.value={};generation.value++;notice.value='本间三组服务配置已清空。';emit('changed')
 }catch(err){if(e===epoch&&err.name!=='AbortError')error.value=err.message}
 finally{if(e===epoch)busy.value=false}
}
onBeforeUnmount(()=>{epoch++;controller?.abort()})
</script>
<template>
<section class="delivery-editor connection-workspace" aria-label="直播间服务配置">
 <header class="delivery-title"><div><div class="eyebrow">{{canEdit?'直播间配置':'提示词与试听'}}</div><h2>{{room.name}}</h2><p>{{tenantId?(internal?'喵飞内部':customerName||'客户直播间')+' · ':''}}{{canEdit?'分组设置，随时试听。':'调整表达，随时试听。'}}</p></div><span class="soft-label">模型与语音 · 当前直播间</span></header>
 <nav class="connection-selector" aria-label="配置功能分组"><button v-for="group in groups" :key="group.key" type="button" :class="['connection-selector-button',{active:activeGroup===group.key}]" :aria-pressed="activeGroup===group.key" @click="activeGroup=group.key">{{group.label}}</button></nav>
 <p v-if="notice" class="settings-notice" role="status">{{notice}}</p>
 <div class="connection-groups">
  <ConnectionGroup v-for="group in groups" :key="`${tenantId||'customer'}/${room.id}/${group.key}/${generation}`" :room="room" :tenant-id="tenantId" :group="group.key" :editable="canEdit" :resetting="busy" v-show="activeGroup===group.key" :active="activeGroup===group.key" @loaded="recordRevision" @changed="emit('changed')" />
 </div>
 <div v-if="canEdit" class="settings-save"><p class="connection-footnote">模型与语音仅用于本直播间；提示词适用于本账号全部直播间。</p><button type="button" class="button danger" :disabled="!canClearAll" @click="error='';clearAllOpen=true">清空本间三组服务配置</button></div>
 <Dialog v-if="canEdit&&clearAllOpen" title="清空本间三组服务配置？" @close="!busy&&(clearAllOpen=false)"><p>将清空「{{room.name}}」的弹幕、过渡·手动、定点·巡游三组服务配置，包括模型、音色、连接参数和全部密钥。清空后需要重新配置；直播资料和音频素材会保留。</p><p v-if="error" class="form-error" role="alert">{{error}}</p><div class="dialog-actions"><button type="button" class="button secondary" :disabled="busy" @click="clearAllOpen=false">取消</button><button type="button" class="button danger" :disabled="!canClearAll" @click="clearAll">{{busy?'正在清空…':'确认清空三组配置'}}</button></div></Dialog>
</section>
</template>
