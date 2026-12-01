<script setup>
import {ref,watch,onBeforeUnmount,computed,nextTick} from 'vue'
import {api} from '../api.js'
import CustomerPrompts from './CustomerPrompts.vue'
import ConnectionEditor from './ConnectionEditor.vue'
import AuditTrail from './AuditTrail.vue'
import Dialog from './Dialog.vue'
import Icon from './Icon.vue'
import LiveControl from './LiveControl.vue'
import DeviceHub from './DeviceHub.vue'
import RobotLinkDialog from './RobotLinkDialog.vue'
import BillingView from './BillingView.vue'
const props=defineProps({target:Object,liveMode:Boolean,actorUserId:String,robotIssuance:{type:Boolean,default:true}})
const emit=defineEmits(['open-configuration','open-live','close-live'])
const audience=ref('customers'),section=ref('delivery'),customers=ref([]),selected=ref(null),sets=ref([]),room=ref(null),service=ref(null),page=ref(1),hasMore=ref(false),tab=ref('rooms'),loading=ref(false),busy=ref(false),error=ref(''),notice=ref(''),grantDialog=ref(false),robotLink=ref(null),newDialog=ref(false),newName=ref(''),newUrl=ref(''),auditAccounts=ref([]),auditTenantId=ref(''),auditName=ref(''),auditRooms=ref([])
const roomEdit=ref(false),roomEditName=ref(''),roomEditUrl=ref(''),roomEditBusy=ref(false),roomEditError=ref('')
const editorRegion=ref(null)
let epoch=0,controller,listedAudience,setsRequest=0
const accountId=c=>String(c.userId||c.id||c.tenantId||'').slice(0,8).toUpperCase()
const customerSettingsPath=()=>room.value&&selected.value?`/sets/${room.value.id}/settings`:''
const customerSettingsUrl=computed(()=>customerSettingsPath()?new URL(customerSettingsPath(),window.location.origin).href:'')
async function copyCustomerLink(){
 try{await navigator.clipboard.writeText(customerSettingsUrl.value);notice.value='已复制客户入口。客户登录自己的账号后，可填写本间模型与语音。'}
 catch{notice.value='浏览器未允许复制，请选择下方链接手动复制。'}
}
function beginSelection(){
 epoch++;controller?.abort();controller=new AbortController()
 selected.value=null;sets.value=[];room.value=null;service.value=null;tab.value='rooms'
 error.value='';notice.value='';grantDialog.value=false;newDialog.value=false;roomEdit.value=false
 busy.value=false;roomEditBusy.value=false;newName.value='';newUrl.value=''
 return epoch
}
async function loadAccounts(next,e){
 const scope=audience.value
 if(listedAudience!==scope){listedAudience=undefined;customers.value=[];hasMore.value=false;page.value=1}
 const r=await api(`/admin/customers?page=${next}&audience=${scope}`,{signal:controller.signal})
 if(e!==epoch)return
 customers.value=r.customers;page.value=next;hasMore.value=r.hasMore;listedAudience=scope
}
async function list(next=1){
 const e=beginSelection();loading.value=true
 try{await loadAccounts(next,e)}catch(err){if(e===epoch&&err.name!=='AbortError')error.value=err.message}
 finally{if(e===epoch)loading.value=false}
}
async function select(c){
 beginSelection();selected.value=c;audience.value=c.internal?'internal':'customers'
 await loadSets()
}
async function loadSets(tenantId=selected.value?.tenantId){
 if(!tenantId)return
 const e=epoch,request=++setsRequest
 loading.value=true;error.value=''
 try{
  const r=await api(`/admin/customers/${encodeURIComponent(tenantId)}/sets`,{signal:controller.signal})
  if(e!==epoch||request!==setsRequest)return
  sets.value=r.sets;service.value=r.service;selected.value={...selected.value,...r.customer}
  audience.value=r.customer.internal?'internal':'customers'
  if(r.customer.internal&&(tab.value==='access'||tab.value==='billing')){tab.value='rooms';grantDialog.value=false}
  if(room.value)room.value=r.sets.find(s=>s.id===room.value.id)||null
 }catch(err){if(e===epoch&&request===setsRequest&&err.name!=='AbortError')error.value=err.message}
 finally{if(e===epoch&&request===setsRequest)loading.value=false}
}
async function openAudit(){
 const e=beginSelection(),options={signal:controller.signal}
 section.value='audit';loading.value=true
 try{
  const [a,b]=await Promise.all([api('/admin/customers?page=1&audience=customers',options),api('/admin/customers?page=1&audience=internal',options)])
  if(e!==epoch)return
  auditAccounts.value=[...(a.customers||[]).map(c=>({...c,group:'客户'})),...(b.customers||[]).map(c=>({...c,group:'喵飞内部'}))]
  const keep=auditAccounts.value.find(c=>c.tenantId===auditTenantId.value)||auditAccounts.value[0]
  if(keep)await selectAuditAccount(keep);else{auditTenantId.value='';auditName.value='';auditRooms.value=[]}
 }catch(err){if(e===epoch&&err.name!=='AbortError')error.value=err.message}finally{if(e===epoch)loading.value=false}
}
async function selectAuditAccount(c){
 if(!c)return
 auditTenantId.value=c.tenantId;auditName.value=c.name;error.value=''
 const e=epoch;auditRooms.value=[]
 try{const r=await api(`/admin/customers/${c.tenantId}/sets`,{signal:controller.signal});if(e===epoch&&auditTenantId.value===c.tenantId)auditRooms.value=r.sets||[]}
 catch(err){if(e===epoch&&auditTenantId.value===c.tenantId&&err.name!=='AbortError')error.value=err.message}
}
async function changeSection(next,nextAudience){
 if(next==='audit'){await openAudit();return}
 if(nextAudience)audience.value=nextAudience
 section.value='delivery';await list()
}
async function grant(){
 if(selected.value?.internal!==false||!service.value||busy.value)return
 const e=epoch,opening=!service.value.byokEnabled
 busy.value=true;error.value=''
 try{
  await api(`/admin/customers/${selected.value.tenantId}/service-access`,{method:'PUT',signal:controller.signal,body:{byokEnabled:opening}})
  if(e!==epoch)return
  grantDialog.value=false;await loadSets()
  if(e===epoch)notice.value=opening?'已开放客户填写入口。所有现有直播间的模型、音色和密钥已清空，请由客户重新填写。':'已关闭客户填写入口。已保存的配置继续使用。'
 }catch(err){if(e===epoch&&err.name!=='AbortError')error.value=err.message}
 finally{if(e===epoch)busy.value=false}
}
async function createRoom(){
 if(!selected.value||busy.value)return
 const e=epoch;busy.value=true;error.value=''
 try{
  const r=await api(`/admin/customers/${selected.value.tenantId}/sets`,{method:'POST',signal:controller.signal,body:{name:newName.value,liveUrl:newUrl.value}})
  if(e!==epoch)return
  newDialog.value=false;await loadSets()
  if(e!==epoch)return
  room.value=sets.value.find(s=>s.id===r.room.id);newName.value='';newUrl.value=''
 }catch(err){if(e===epoch&&err.name!=='AbortError')error.value=err.message}
 finally{if(e===epoch)busy.value=false}
}
function openRoomEdit(){if(!room.value)return;roomEditName.value=room.value.name;roomEditUrl.value=room.value.liveUrl||'';roomEditError.value='';roomEdit.value=true}
async function saveRoomEdit(){
 if(!room.value||!selected.value||roomEditBusy.value)return
 const e=epoch;roomEditBusy.value=true;roomEditError.value=''
 try{
  const result=await api(`/admin/customers/${encodeURIComponent(selected.value.tenantId)}/sets/${encodeURIComponent(room.value.id)}`,{method:'PATCH',signal:controller.signal,body:{name:roomEditName.value.trim(),liveUrl:roomEditUrl.value.trim()}})
  if(e!==epoch)return
  room.value={...room.value,...result.room};sets.value=sets.value.map(item=>item.id===room.value.id?room.value:item)
  roomEdit.value=false;notice.value='直播间已更新。'
 }catch(err){if(e===epoch&&err.name!=='AbortError')roomEditError.value=err.message}
 finally{if(e===epoch)roomEditBusy.value=false}
}
async function openTarget(){
 if(!props.target?.tenantId){section.value='delivery';await list();return}
 if(!props.liveMode&&section.value==='delivery'&&selected.value?.tenantId===props.target.tenantId&&room.value?.id===props.target.roomId){
  tab.value='rooms';await focusEditor(epoch);return
 }
 const e=beginSelection(),roomId=props.target.roomId
 section.value='target';await loadSets(props.target?.tenantId)
 if(e!==epoch)return
 room.value=sets.value.find(item=>item.id===roomId)||null
 section.value=props.liveMode&&room.value?'live':'delivery'
 if(!room.value&&!error.value)error.value='未找到这个直播间，请从列表选择。'
 if(section.value==='delivery'){
  if(listedAudience!==audience.value){
   try{await loadAccounts(1,e)}catch(err){if(e===epoch&&err.name!=='AbortError'&&!error.value)error.value=err.message}
  }
  if(e===epoch&&room.value)await focusEditor(e)
 }
}
async function focusEditor(e){
 await nextTick()
 if(e!==epoch||!editorRegion.value)return
 editorRegion.value.focus({preventScroll:true})
 editorRegion.value.scrollIntoView({block:'start'})
}
function openConfiguration(targetRoom){
 const tenantId=selected.value.tenantId
 if(!props.liveMode&&tenantId===props.target?.tenantId&&targetRoom.id===props.target?.roomId){
  room.value=targetRoom;tab.value='rooms';focusEditor(epoch)
 }else emit('open-configuration',{tenantId,roomId:targetRoom.id})
}
const currentRoomTarget=computed(()=>{
 if(section.value==='target')return props.target
 if((section.value==='delivery'||section.value==='live')&&tab.value==='rooms'&&room.value&&selected.value)
  return {tenantId:selected.value.tenantId,roomId:room.value.id}
 return null
})
defineExpose({currentRoomTarget})
watch([()=>props.target,()=>props.liveMode],openTarget,{immediate:true});onBeforeUnmount(()=>{epoch++;controller?.abort()})
</script>
<template>
<div class="view-enter platform-admin delivery-console"><header v-if="section==='delivery'||section==='audit'" class="page-heading"><div><div class="eyebrow">喵飞管理</div><h1>客户与直播间</h1><p>选择账号，管理直播间与服务。</p></div></header>
<div v-if="section==='delivery'||section==='audit'" class="delivery-audience"><button :class="['button',section==='delivery'&&audience==='customers'?'primary':'secondary']" :disabled="busy" @click="changeSection('delivery','customers')">客户</button><button :class="['button',section==='delivery'&&audience==='internal'?'primary':'secondary']" :disabled="busy" @click="changeSection('delivery','internal')">喵飞内部</button><button :class="['button',section==='audit'?'primary':'secondary']" :disabled="busy" @click="changeSection('audit')">安全记录</button></div>
<p v-if="error" class="error-banner" role="alert">{{error}}</p><p v-if="notice" class="settings-notice" role="status">{{notice}}</p>
<LiveControl v-if="section==='live'&&room&&selected" :key="selected.tenantId+'/'+room.id" :room="room" :rooms="[room]" :tenant-id="selected.tenantId" :customer-name="selected.name" scoped platform-admin @open-configuration="emit('open-configuration',$event)" @back="emit('close-live')" @edit-room="openRoomEdit" />
<p v-else-if="section==='target'" class="inline-loading" role="status">正在读取直播间…</p>
<div class="admin-layout" v-else-if="section==='delivery'"><section class="panel customer-panel"><div class="section-title"><h2>{{audience==='internal'?'内部账号':'客户账号'}}</h2><span class="count-label">第 {{page}} 页</span></div><p v-if="!customers.length&&!loading" class="helper">暂无{{audience==='internal'?'内部':'客户'}}账号。</p><div class="customer-list"><button v-for="c in customers" :key="c.id" :class="['customer-item',{selected:selected?.tenantId===c.tenantId}]" :disabled="busy" @click="select(c)"><span class="avatar">{{c.name?.slice(0,1)}}</span><span><strong>{{c.name}}</strong><small>账号 {{accountId(c)}}</small></span><Icon name="chevron" :size="16"/></button></div><div class="admin-pagination"><button class="button subtle" :disabled="page===1||loading||busy" @click="list(page-1)">上一页</button><button class="button subtle" :disabled="!hasMore||loading||busy" @click="list(page+1)">下一页</button></div></section>
<section class="admin-sets"><div v-if="!selected" class="large-empty compact"><Icon name="room" :size="36"/><h2>先选择{{audience==='internal'?'内部账号':'一位客户'}}。</h2><p>每间独立配置，客户内容与服务凭据互不混用。</p></div><template v-else><div class="delivery-customer-heading"><div><h2>{{selected.name}}</h2><p>账号 {{accountId(selected)}} · {{sets.length}} 个直播间</p></div><span class="soft-label">{{audience==='internal'?'喵飞内部':'客户交付'}}</span></div>
<div class="delivery-section-tabs"><button :class="{active:tab==='rooms'}" @click="tab='rooms'">直播间与配置</button><button v-if="robotIssuance" :class="{active:tab==='devices'}" @click="tab='devices'">已连接设备</button><button :class="{active:tab==='prompts'}" @click="tab='prompts'">提示词与表达</button><button v-if="selected.internal===false" :class="{active:tab==='billing'}" @click="tab='billing'">喵飞豆</button><button v-if="selected.internal===false" :class="{active:tab==='access'}" @click="tab='access'">客户设置权限</button></div>
<template v-if="tab==='rooms'"><div class="section-title"><div><h3>直播间</h3></div><button class="button secondary" :disabled="busy" @click="newDialog=true">新建直播间</button></div><div v-if="loading" class="inline-loading">正在读取…</div><div v-else-if="!sets.length" class="large-empty compact"><h3>从第一间开始。</h3><p>创建直播间后即可设置。</p></div>
<div class="delivery-room-list"><div v-for="s in sets" :key="s.id" :class="['panel','delivery-room-row',{selected:room?.id===s.id}]"><div class="delivery-room-identity"><Icon name="room" :size="20"/><span><strong>{{s.name}}</strong><small>{{s.configured?'已有配置':'尚未配置'}}</small></span></div><div class="delivery-room-actions"><button type="button" class="button secondary" @click="openConfiguration(s)">模型与语音</button><button type="button" class="button secondary" @click="robotLink=s">机器人连接</button><button type="button" class="button secondary" @click="room=s;emit('open-live',{tenantId:selected.tenantId,roomId:s.id})">直播控制</button></div></div></div>
<section v-if="room&&selected.internal===false" class="panel customer-room-access"><div><span class="eyebrow">客户入口</span><h3>{{service?.byokEnabled?'客户可自行配置':'客户暂不能自行配置'}}</h3><p>{{service?.byokEnabled?'客户登录后可填写模型与语音、编辑提示词并试听。':'您可代配模型与语音；客户可编辑提示词并试听。'}}</p></div><template v-if="service?.byokEnabled"><label class="field"><span>客户设置链接</span><input :value="customerSettingsUrl" readonly @focus="$event.target.select()"/></label><button class="button secondary" @click="copyCustomerLink">复制客户入口</button></template><button v-else class="button secondary" @click="tab='access'">开放客户自行配置</button></section><div v-if="room" ref="editorRegion" class="admin-editor-region" role="region" aria-label="模型与语音" tabindex="-1"><ConnectionEditor :key="selected.tenantId+'/'+room.id" :room="room" :tenant-id="selected.tenantId" :customer-name="selected.name" :internal="audience==='internal'" @changed="loadSets()"/></div></template>
<DeviceHub v-else-if="tab==='devices'&&robotIssuance" :key="selected.tenantId" :tenant-id="selected.tenantId" :account-name="selected.name" :rooms="sets" platform-admin @create-room="newDialog=true" />
<CustomerPrompts v-else-if="tab==='prompts'" :key="selected.tenantId" :customer="selected"/>
<BillingView v-else-if="tab==='billing'&&selected.internal===false" :key="selected.tenantId" :tenant-id="selected.tenantId" admin embedded />
<section v-else-if="service&&selected.internal===false" class="panel account-access-panel"><h2>客户能否自行设置模型与语音？</h2><p>这是整个客户账号的填写权限，适用于已有与未来直播间。没有填写权限时，客户仍可编辑提示词、使用三类试听。</p><p>开放时，系统会先清空此账号所有现有直播间的模型、音色和密钥，再显示填写入口。直播资料、音频和提示词不受影响。</p><p class="helper">请在客户准备好重新填写时开放。开放后，可在「直播间与配置」复制客户入口；关闭权限不会删除客户已填的配置。</p><span class="soft-label">{{service.byokEnabled?'客户可自行设置':'客户不可自行设置'}}</span><div class="dialog-actions"><button class="button secondary" :disabled="busy" @click="grantDialog=true">{{service.byokEnabled?'关闭客户设置权限':'允许客户自行设置'}}</button></div></section>
</template></section></div>
<section v-else class="panel delivery-audit-section"><h2>安全记录</h2><p class="helper">选择一个账号，查看它的操作记录。客户账号登录后看不到此入口。</p><label class="field"><span>账号</span><select :value="auditTenantId" @change="selectAuditAccount(auditAccounts.find(c=>c.tenantId===$event.target.value))"><option v-for="c in auditAccounts" :key="c.tenantId" :value="c.tenantId">{{c.group}} · {{c.name}}</option></select></label><p v-if="!auditAccounts.length&&!loading" class="helper">暂无账号。</p><AuditTrail v-if="auditTenantId" :key="auditTenantId+'/audit'" :tenant-id="auditTenantId" :customer-name="auditName" :rooms="auditRooms" :actor-user-id="actorUserId"/></section>
<Dialog v-if="grantDialog" :title="service.byokEnabled?'关闭客户设置权限？':'允许客户自行设置？'" @close="!busy&&(grantDialog=false)"><p>{{service.byokEnabled?'客户将看不到模型与语音填写入口；提示词编辑和三类试听仍可使用。已保存配置与运行服务继续保留。':'系统将立即清空此账号所有现有直播间的三组模型、音色和密钥，再开放客户填写入口。清空后，需要重新填写才能使用相应服务。直播资料、音频和提示词保留。'}}</p><p v-if="error" class="form-error">{{error}}</p><div class="dialog-actions"><button class="button secondary" :disabled="busy" @click="grantDialog=false">取消</button><button class="button primary" :disabled="busy" @click="grant">{{service.byokEnabled?'关闭权限':'清空并开放'}}</button></div></Dialog>
<Dialog v-if="newDialog" title="新建直播间" @close="!busy&&(newDialog=false)"><form @submit.prevent="createRoom"><label class="field"><span>直播间名称</span><input v-model="newName" maxlength="80" required/></label><label class="field"><span>抖音直播间链接（可稍后填写）</span><input v-model="newUrl" placeholder="https://live.douyin.com/…"/></label><p class="helper">新房间配置初始为空。您与获准客户可直接填写；创建不会启动采集或绑定机器人。</p><p v-if="error" class="form-error">{{error}}</p><div class="dialog-actions"><button type="button" class="button secondary" :disabled="busy" @click="newDialog=false">取消</button><button class="button primary" :disabled="busy">创建直播间</button></div></form></Dialog>
<Dialog v-if="roomEdit" title="编辑直播间" @close="!roomEditBusy&&(roomEdit=false)"><form @submit.prevent="saveRoomEdit"><label class="field"><span>直播间名称</span><input v-model="roomEditName" maxlength="80" required :disabled="roomEditBusy"/></label><label class="field"><span>直播间链接</span><input v-model="roomEditUrl" type="url" maxlength="2048" placeholder="https://live.douyin.com/… 或 https://live.kuaishou.com/u/…" :disabled="roomEditBusy"/></label><p class="helper">支持抖音、快手。抖音填 live.douyin.com/房间号，快手填 live.kuaishou.com/u/ID。</p><p v-if="roomEditError" class="form-error" role="alert">{{roomEditError}}</p><div class="dialog-actions"><button type="button" class="button secondary" :disabled="roomEditBusy" @click="roomEdit=false">取消</button><button class="button primary" :disabled="roomEditBusy">{{roomEditBusy?'正在保存…':'保存'}}</button></div></form></Dialog>
<RobotLinkDialog v-if="robotLink&&selected" :key="robotLink.id" :room="robotLink" :tenant-id="selected.tenantId" @close="robotLink=null" @changed="loadSets()" />
</div>
</template>

<style scoped>
.admin-editor-region{scroll-margin-top:100px}
</style>
