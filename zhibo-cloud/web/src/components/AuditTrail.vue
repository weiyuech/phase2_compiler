<script setup>
import {ref,watch,onBeforeUnmount,computed} from 'vue'
import {api} from '../api.js'

const props=defineProps({tenantId:String,actorUserId:String,customerName:String,rooms:{type:Array,default:()=>[]}})
const categories=[['authentication','登录'],['authorization','权限'],['configuration','配置'],['credentials','密钥'],['administration','管理操作'],['runtime','运行与测试']]
const labels={
 'auth.register':'注册账号','auth.login':'登录','auth.logout':'退出登录','auth.reauthentication':'重新验证身份','auth.session_revoked':'会话被撤销',
 'access.denied':'访问被拒绝','configuration.viewed':'查看配置','configuration.updated':'更新配置','credential.revealed':'显示密钥','credential.updated':'更新密钥','credential.cleared':'移除密钥',
 'account.client_config_permission_changed':'客户配置权限变更','admin.customer_workspace_opened':'进入客户工作空间','admin.content_viewed':'查阅安全记录','admin.content_exported':'导出客户资料','admin.configuration_viewed':'查看客户配置','admin.configuration_updated':'修改客户配置','admin.credential_revealed':'显示客户密钥','admin.function_test_run':'运行客户功能测试','admin.device_binding_changed':'设备配对变更','workspace.content_exported':'导出工作空间资料',
 'runtime.started':'开始运行','runtime.stopped':'停止运行','runtime.failed':'运行失败','function.test_run':'运行功能测试'
}
const outcomes={success:'成功',denied:'已拒绝',failure:'失败'}
const reasons={
 'invalid_credentials':'密码不正确','session_expired':'登录已过期','permission_denied':'没有权限','validation_failed':'填写内容有误',
 'provider_unavailable':'服务商暂不可用','quota_exceeded':'额度已用完','audit_capacity':'记录空间已满','internal_failure':'系统内部错误'
}
const roomNames=computed(()=>Object.fromEntries((props.rooms||[]).map(room=>[String(room.id).toLowerCase(),room.name])))
const prefix=()=>`/admin/customers/${props.tenantId}/security-audit`

function actorLabel(id,type){
 if(!id)return '系统'
 if(id===props.actorUserId)return '您'
 return String(type).startsWith('admin.')?'喵飞管理员':'客户账号'
}
function targetLabel(event){
 const id=event.target_id
 if(!id)return ''
 const key=String(id).toLowerCase()
 if(key===String(props.tenantId).toLowerCase())return '本账号'
 if(roomNames.value[key])return `直播间：${roomNames.value[key]}`
 return String(event.event_type).startsWith('auth.')?'登录账号':'已移除的对象'
}
function detail(event){
 return [actorLabel(event.actor_user_id,event.event_type),outcomes[event.outcome]||event.outcome,
  event.reason_code?reasons[event.reason_code]||event.reason_code:'',targetLabel(event),
  event.revision!=null?`配置第 ${event.revision} 版`:''].filter(Boolean).join(' · ')
}
function time(value){const date=new Date(value);return Number.isNaN(date.getTime())?value:new Intl.DateTimeFormat('zh-CN',{dateStyle:'medium',timeStyle:'medium'}).format(date)}

const category=ref('configuration'),events=ref([]),archives=ref([]),archiveRows=ref([]),selectedArchive=ref(null),nextCursor=ref(null),loading=ref(false),error=ref('')
let controller
async function load(reset=true){controller?.abort();controller=new AbortController();loading.value=true;error.value='';if(reset){events.value=[];nextCursor.value=null;selectedArchive.value=null;archiveRows.value=[]}try{
 const query=new URLSearchParams({category:category.value,limit:'100'});if(!reset&&nextCursor.value){query.set('beforeId',nextCursor.value.id);query.set('beforeCreatedAt',nextCursor.value.createdAt)}
 const response=await api(`${prefix()}?${query}`,{signal:controller.signal});events.value=reset?response.events:[...events.value,...response.events];nextCursor.value=response.nextCursor
 const archiveResponse=await api(`${prefix()}/archives?category=${encodeURIComponent(category.value)}`,{signal:controller.signal});archives.value=archiveResponse.archives
 }catch(err){if(err.name!=='AbortError')error.value=err.message}finally{loading.value=false}}
async function openArchive(item){controller?.abort();controller=new AbortController();loading.value=true;error.value='';selectedArchive.value=item;archiveRows.value=[];try{const response=await api(`${prefix()}/archives/${item.archiveId}?category=${encodeURIComponent(category.value)}`,{signal:controller.signal});archiveRows.value=response.events}catch(err){if(err.name!=='AbortError')error.value=err.message}finally{loading.value=false}}
watch(()=>`${props.tenantId}/${category.value}`,()=>{if(props.tenantId)load(true)},{immediate:true})
onBeforeUnmount(()=>controller?.abort())
</script>
<template>
<section class="audit-trail" aria-label="安全记录">
 <p class="helper"><strong>{{customerName||'当前账号'}}的安全记录</strong> · 只记录谁、何时、做了什么与配置第几版，不含密钥、提示词或弹幕内容。</p>
 <p v-if="error" class="form-error" role="alert">{{error}}</p>
 <label class="field"><span>类别</span><select v-model="category"><option v-for="[key,label] in categories" :key="key" :value="key">{{label}}</option></select></label>
 <div v-if="selectedArchive" class="audit-archive-heading"><button class="text-button" @click="selectedArchive=null;archiveRows=[]">← 返回</button><strong>更早的记录 · 共 {{selectedArchive.count}} 条 · {{time(selectedArchive.firstEventAt)}} — {{time(selectedArchive.lastEventAt)}}</strong></div>
 <div v-if="loading" class="inline-loading">正在读取…</div>
 <template v-else-if="selectedArchive">
  <ol class="audit-events"><li v-for="event in archiveRows" :key="event.id"><div><strong>{{labels[event.event_type]||event.event_type}}</strong><span>{{time(event.created_at)}}</span></div><p :title="event.target_id?'完整编号：'+event.target_id:undefined">{{detail(event)}}</p></li></ol>
 </template>
 <template v-else>
  <div v-if="archives.length" class="audit-archives"><h3>更早的记录</h3><button v-for="item in archives" :key="item.archiveId" class="audit-archive-item" @click="openArchive(item)"><span><strong>{{time(item.firstEventAt)}} — {{time(item.lastEventAt)}}</strong><small>{{item.count}} 条 · {{Math.ceil(item.bytes/1024)}} KB</small></span><span>查看 ›</span></button></div>
  <h3 class="audit-list-title">最近记录</h3>
  <ol v-if="events.length" class="audit-events"><li v-for="event in events" :key="event.id"><div><strong>{{labels[event.event_type]||event.event_type}}</strong><span>{{time(event.created_at)}}</span></div><p :title="event.target_id?'完整编号：'+event.target_id:undefined">{{detail(event)}}</p></li></ol><p v-else class="audit-empty">暂无记录。</p>
  <button v-if="nextCursor" class="button secondary" :disabled="loading" @click="load(false)">加载更早记录</button>
 </template>
</section>
</template>
