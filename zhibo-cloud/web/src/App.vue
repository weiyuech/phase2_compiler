<script setup>
import { computed, onMounted, onBeforeUnmount, reactive, ref } from 'vue'
import { api, apiUpload, configureUnauthorized, resetSession, setWorkspaceUser, setCsrfToken } from './api.js'
import Icon from './components/Icon.vue'
import Dialog from './components/Dialog.vue'
import AuthView from './components/AuthView.vue'
import Overview from './components/Overview.vue'
import LiveControl from './components/LiveControl.vue'
import ProfilesView from './components/ProfilesView.vue'
import AdminView from './components/AdminView.vue'
import BillingView from './components/BillingView.vue'

const loading = ref(true); const busy = ref(false); const user = ref(null)
const authError = ref(''); const error = ref(''); const notice = ref('')
const rooms = ref([]); const devices = ref([]); const points = ref([])
const selectedRoom = ref(''); const tab = ref('overview'); const pointsLoading = ref(false)
const highlightRoomId = ref('')
const rewrites = ref({}); const rewritingId = ref('')
const assets = ref([]); const assetBusy = ref(false)
const dialog = ref(null); const dialogError = ref(''); const form = reactive({})
const exportDialog = ref(false)
const nav = computed(()=>[{key:'overview',label:'总览',icon:'grid'},{key:'live',label:'直播控制',icon:'live'},{key:'voice',label:'模型与语音',icon:'voice'},...(user.value?.platformAdmin?[{key:'admin',label:'平台管理',icon:'shield'}]:[{key:'billing',label:'喵飞豆',icon:'beans'}])])
const room = computed(()=>rooms.value.find(item=>item.id===selectedRoom.value))
function settingsIdFromPath(){const match=window.location.pathname.match(/^\/sets\/([^/]+)\/settings\/?$/);return match?match[1]:''}
function adminSettingsFromPath(){const match=window.location.pathname.match(/^\/admin\/customers\/([^/]+)\/sets\/([^/]+)\/settings\/?$/);return match?{tenantId:match[1],roomId:match[2]}:null}
function adminLiveFromPath(){const match=window.location.pathname.match(/^\/admin\/customers\/([^/]+)\/sets\/([^/]+)\/live\/?$/);return match?{tenantId:match[1],roomId:match[2]}:null}
const adminView=ref(null)
const adminSettingsTarget=ref(adminSettingsFromPath())
const adminLiveTarget=ref(adminLiveFromPath())
const settingsTarget=ref(settingsIdFromPath())
const missingSet=computed(()=>Boolean(settingsTarget.value&&!rooms.value.some(item=>item.id===settingsTarget.value)))
let pointRequest = 0; let noticeTimer
let sessionChannel;let refreshGeneration=0

function clearAccount() {
  resetSession(); pointRequest += 1; user.value=null; rooms.value=[]; devices.value=[]; points.value=[]; assets.value=[]; assetBusy.value=false; rewrites.value={}; rewritingId.value=''; selectedRoom.value=''; highlightRoomId.value=''; tab.value='overview'; dialog.value=null; exportDialog.value=false; error.value=''; notice.value=''; dialogError.value=''; Object.keys(form).forEach(key=>delete form[key]); clearTimeout(noticeTimer)
}
configureUnauthorized(()=>{refreshGeneration+=1;clearAccount();loading.value=false;busy.value=false;authError.value='登录已过期或账号已切换，请重新登录。'})
function announceSession(){sessionChannel?.postMessage({event:'session-changed',nonce:crypto.randomUUID()})}
async function refreshSession({discard=false,initial=false}={}){
  const refresh=++refreshGeneration
  const previousUser=user.value?.id
  const showLoading=discard||initial
  if(discard){clearAccount();busy.value=false}
  if(showLoading)loading.value=true
  try{
    const data=await api('/auth/me',{allowUnauthorized:true,updateCsrf:false})
    if(refresh!==refreshGeneration)return
    if(!discard&&!initial&&previousUser&&data.user?.id===previousUser){
      setCsrfToken(data.csrfToken);setWorkspaceUser(data.user.id);user.value=data.user;if(tab.value==='admin'&&!data.user.platformAdmin)navigate('overview');else if(tab.value==='billing'&&data.user.platformAdmin)redirectAdminBilling();return
    }
    if(previousUser&&data.user?.id!==previousUser){clearAccount();busy.value=false}
    setCsrfToken(data.csrfToken);user.value=data.user;setWorkspaceUser(data.user?.id);loading.value=true
    await bootstrap()
    if(refresh===refreshGeneration)authError.value=''
  }catch(e){
    if(refresh!==refreshGeneration||e.name==='AbortError')return
    if(e.status===401){
      if(previousUser||showLoading){clearAccount();busy.value=false;if(previousUser)authError.value='登录已过期，请重新登录。'}
    }else if(showLoading){clearAccount();busy.value=false;authError.value='暂时无法连接服务，请检查网络后重试。'}
    else if(user.value)error.value='暂时无法验证登录状态，请检查网络后重试。'
  }finally{if(refresh===refreshGeneration)loading.value=false}
}
function visibilityChanged(){if(document.visibilityState==='visible'){refreshSession();if(user.value?.platformAdmin)void loadAttention()}}
function showNotice(message) { notice.value=message; clearTimeout(noticeTimer); noticeTimer=setTimeout(()=>notice.value='',5000) }
async function bootstrap() {
  const data = await api('/bootstrap')
  user.value=data.user;setWorkspaceUser(data.user?.id); rooms.value=data.rooms||[]; devices.value=data.devices||[]
  if(user.value?.platformAdmin)void loadAttention()
  if(/^\/billing\/?$/.test(window.location.pathname)){if(user.value?.platformAdmin)redirectAdminBilling();else tab.value='billing';if(!rooms.value.some(item=>item.id===selectedRoom.value))selectedRoom.value=rooms.value[0]?.id||''}
  else if(settingsTarget.value){selectedRoom.value=rooms.value.some(item=>item.id===settingsTarget.value)?settingsTarget.value:'';tab.value='voice'}
  else{if(!rooms.value.some(item=>item.id===selectedRoom.value))selectedRoom.value=rooms.value[0]?.id||'';if((window.location.pathname==='/admin'||adminSettingsTarget.value||adminLiveTarget.value)&&user.value?.platformAdmin)tab.value='admin'}
  await loadPoints()
  await loadAssets()
}
async function loadAssets(){try{const data=await api('/assets');assets.value=data.assets||[]}catch(e){if(e.name!=='AbortError')error.value=e.message}}
async function uploadAsset(file){
  if(!file)return
  if(!/\.mp3$/i.test(file.name)||file.size===0||file.size>5*1024*1024){error.value='请选择不超过 5 MB 的 MP3 文件。';return}
  assetBusy.value=true;error.value=''
  try{const data=new FormData();data.append('file',file);await apiUpload('/assets',data);await loadAssets();showNotice('音频素材已上传。')}
  catch(e){if(e.name!=='AbortError')error.value=e.message}
  finally{assetBusy.value=false}
}
async function loadPoints() {
  const request=++pointRequest; const id=selectedRoom.value; points.value=[]
  if (!id) {pointsLoading.value=false;return}
  pointsLoading.value=true
  try {const data=await api(`/rooms/${encodeURIComponent(id)}/points`);if(request===pointRequest&&id===selectedRoom.value)points.value=Array.isArray(data)?data:data.points||[]}
  catch(e){if(e.name!=='AbortError'&&request===pointRequest)error.value=e.message}
  finally{if(request===pointRequest)pointsLoading.value=false}
}
async function authenticate(values) {
  refreshGeneration+=1;loading.value=false;busy.value=true;authError.value=''
  try {
    clearAccount()
    const data=await api(`/auth/${values.mode}`,{method:'POST',body:values.mode==='register'?{name:values.name,email:values.email,password:values.password}:{email:values.email,password:values.password},allowUnauthorized:true})
    user.value=data.user;setWorkspaceUser(data.user?.id);announceSession()
    await api('/auth/me')
    await bootstrap()
  } catch(e) {if(e.name!=='AbortError'){clearAccount();authError.value=e.message}}
  finally{busy.value=false}
}
async function logout() {
  refreshGeneration+=1;busy.value=true;error.value=''
  try {await api('/auth/logout',{method:'POST',body:{}});announceSession();clearAccount();authError.value=''}
  catch(e){if(e.name!=='AbortError')error.value='退出未完成，请检查网络后重试。'}
  finally{busy.value=false}
}
function redirectAdminBilling(){
  tab.value='admin';adminSettingsTarget.value=null;adminLiveTarget.value=null;settingsTarget.value=''
  window.history.replaceState({},'', '/admin')
}
function navigate(value){
  if(value==='billing'&&user.value?.platformAdmin)value='admin'
  if(value==='admin'&&!user.value?.platformAdmin)return
  const scopedTarget=user.value?.platformAdmin&&tab.value==='admin'&&adminView.value?.currentRoomTarget
  if(scopedTarget&&value==='voice')return openAdminConfiguration(scopedTarget)
  if(scopedTarget&&value==='live')return openAdminLive(scopedTarget)
  tab.value=value;error.value='';adminSettingsTarget.value=null;adminLiveTarget.value=null;settingsTarget.value=value==='voice'?selectedRoom.value:''
  const path=value==='voice'&&selectedRoom.value?`/sets/${encodeURIComponent(selectedRoom.value)}/settings`:value==='admin'?'/admin':value==='billing'?'/billing':'/'
  if(window.location.pathname!==path)window.history.pushState({},'',path)
  window.scrollTo({top:0,behavior:'instant'})
}
function selectRoom(id,goToLive=false){if(!rooms.value.some(item=>item.id===id))return;selectedRoom.value=id;rewrites.value={};rewritingId.value='';loadPoints();if(goToLive)navigate('live');else if(tab.value==='voice')navigate('voice')}
function enterOverviewRoom(id){highlightRoomId.value='';selectRoom(id,true)}
function applyLocation(){adminSettingsTarget.value=adminSettingsFromPath();adminLiveTarget.value=adminLiveFromPath();settingsTarget.value=settingsIdFromPath();if(!user.value)return;if(user.value.platformAdmin&&/^\/billing\/?$/.test(window.location.pathname)){redirectAdminBilling();return}if(settingsTarget.value){selectedRoom.value=rooms.value.some(item=>item.id===settingsTarget.value)?settingsTarget.value:'';tab.value='voice';loadPoints()}else{tab.value=/^\/billing\/?$/.test(window.location.pathname)?'billing':(window.location.pathname==='/admin'||adminSettingsTarget.value||adminLiveTarget.value)&&user.value.platformAdmin?'admin':'overview';if(!selectedRoom.value)selectedRoom.value=rooms.value[0]?.id||''}}
function openAdminConfiguration(target){
 if(!user.value?.platformAdmin||!target?.tenantId||!target.roomId)return
 adminSettingsTarget.value={...target};adminLiveTarget.value=null;settingsTarget.value='';tab.value='admin';error.value=''
 const path=`/admin/customers/${encodeURIComponent(target.tenantId)}/sets/${encodeURIComponent(target.roomId)}/settings`
 if(window.location.pathname!==path)window.history.pushState({},'',path)
}
function openAdminLive(target){
 adminSettingsTarget.value=null;adminLiveTarget.value=target;tab.value='admin'
 const path=`/admin/customers/${encodeURIComponent(target.tenantId)}/sets/${encodeURIComponent(target.roomId)}/live`
 if(window.location.pathname!==path)window.history.pushState({},'',path)
}
const attention = ref([])
const attentionHidden = ref([])
let attentionTimer
async function loadAttention() {
  if (!user.value?.platformAdmin) { attention.value = []; return }
  try {
    const data = await api('/admin/attention')
    const items = Array.isArray(data?.items) ? data.items : []
    attention.value = items.filter(item => !attentionHidden.value.includes(item.runId))
  } catch { /* a failed poll must never disturb the page */ }
}
function dismissAttention(runId) {
  attentionHidden.value = [...attentionHidden.value, runId]
  attention.value = attention.value.filter(item => item.runId !== runId)
}
function openAttention(item) { openAdminLive({ tenantId: item.tenantId, roomId: item.roomId }) }
function closeAdminLive(){adminLiveTarget.value=null;tab.value='admin';if(window.location.pathname!=='/admin')window.history.pushState({},'','/admin')}
function updateRoomService(service){rooms.value=rooms.value.map(item=>(service.scope==='account'||item.id===service.roomId)?{...item,byokEnabled:service.byokEnabled}:item)}
async function previewRewrite(point){
  const scope=selectedRoom.value;const account=user.value?.id;const request=pointRequest
  rewritingId.value=point.id;error.value=''
  try{
    const result=await api(`/rooms/${encodeURIComponent(scope)}/points/${encodeURIComponent(point.id)}/rewrite`,{method:'POST',body:{}})
    if(scope===selectedRoom.value&&account===user.value?.id&&request===pointRequest)rewrites.value={...rewrites.value,[point.id]:{text:result.text,provider:result.provider}}
  }catch(e){if(e.name!=='AbortError'&&scope===selectedRoom.value)error.value=e.message}
  finally{if(scope===selectedRoom.value&&rewritingId.value===point.id)rewritingId.value=''}
}
function exportData(){exportDialog.value=true}
async function runExport(){
  busy.value=true;error.value=''
  try{
    const data=await api('/export',{method:'POST',body:{}});const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));const link=document.createElement('a');link.href=url;link.download=`miaofei-workspace-${new Date().toISOString().slice(0,10)}.json`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);exportDialog.value=false;showNotice('个人数据已导出。')
  }catch(e){if(e.name!=='AbortError')error.value=e.message}
  finally{busy.value=false}
}
function openDialog(type,item=null,origin=''){
  dialogError.value='';Object.keys(form).forEach(key=>delete form[key])
  if(type==='room')Object.assign(form,{name:item?.name||'',liveUrl:item?.liveUrl||''})
  if(type==='point')Object.assign(form,{name:item?.name||'',body:item?.body||'',playMode:item?.playMode||'tts',enabled:item?.enabled??true,sort:item?.sort??points.value.length+1,audioAssetId:item?.audioAssetId||''})
  dialog.value={type,item,origin}
}
function closeDialog(){if(!busy.value)dialog.value=null}
async function saveDialog(){
  busy.value=true;dialogError.value='';const current=dialog.value
  try{
    if(current.type==='room'){
      const result=await api(`/rooms${current.item?`/${encodeURIComponent(current.item.id)}`:''}`,{method:current.item?'PATCH':'POST',body:{name:form.name.trim(),liveUrl:form.liveUrl.trim()}})
      if(!current.item){selectedRoom.value=result.room?.id||result.id||'';settingsTarget.value=''}
      await bootstrap();showNotice(current.item?'直播组合已更新。':'直播组合已创建。')
      if(!current.item){
        if(current.origin==='overview'){highlightRoomId.value=selectedRoom.value;navigate('overview')}
        else navigate('live')
      }
    }else if(current.type==='point'){
      const pointId=current.item?.id||current.savedId
      const result=await api(`/rooms/${encodeURIComponent(selectedRoom.value)}/points${pointId?`/${encodeURIComponent(pointId)}`:''}`,{method:pointId?'PATCH':'POST',body:{name:form.name.trim(),body:form.body,playMode:form.playMode,enabled:form.enabled,sort:Number(form.sort)}})
      current.savedId=pointId||result.point?.id||result.id
      const nextAsset=form.playMode==='mp3'?form.audioAssetId:null
      if(nextAsset||(current.item?.audioAssetId||current.audioLinked)){
        try{await api(`/rooms/${encodeURIComponent(selectedRoom.value)}/points/${encodeURIComponent(current.savedId)}/audio`,{method:'PUT',body:{assetId:nextAsset}});current.audioLinked=nextAsset}
        catch(e){if(e.name!=='AbortError')e.message=`点位内容已保存，音频关联尚未完成：${e.message}`;throw e}
      }
      rewrites.value={};await loadPoints();showNotice(current.item?'播报内容已更新。':'播报点位已添加。')
    }else if(current.type==='delete-room'){
      await api(`/rooms/${encodeURIComponent(current.item.id)}`,{method:'DELETE',body:{}});await bootstrap();showNotice('直播组合已删除。')
    }else if(current.type==='delete-point'){
      await api(`/rooms/${encodeURIComponent(selectedRoom.value)}/points/${encodeURIComponent(current.item.id)}`,{method:'DELETE',body:{}});rewrites.value={};await loadPoints();showNotice('播报点位已删除。')
    }else if(current.type==='delete-asset'){
      await api(`/assets/${encodeURIComponent(current.item.id)}`,{method:'DELETE',body:{}});await loadAssets();await loadPoints();showNotice('音频素材已删除。')
    }
    dialog.value=null
  }catch(e){if(e.name!=='AbortError')dialogError.value=e.message}
  finally{busy.value=false}
}
onMounted(()=>{
  if('BroadcastChannel' in window){sessionChannel=new BroadcastChannel('miaofei-session');sessionChannel.onmessage=event=>{if(event.data?.event==='session-changed')refreshSession({discard:true})}}
  document.addEventListener('visibilitychange',visibilityChanged)
  window.addEventListener('popstate',applyLocation)
  refreshSession({initial:true})
  // Only a platform admin can act on a held tour; everyone else never polls.
  attentionTimer=setInterval(()=>{if(user.value?.platformAdmin)void loadAttention()},30000)
})
onBeforeUnmount(()=>{sessionChannel?.close();document.removeEventListener('visibilitychange',visibilityChanged);window.removeEventListener('popstate',applyLocation);clearTimeout(noticeTimer);clearInterval(attentionTimer);resetSession()})
</script>

<template>
  <div v-if="loading" class="launch-screen" role="status"><span class="brand-mark"><Icon name="voice" :size="25" /></span><span>正在打开您的工作空间</span><span class="spinner"></span></div>
  <AuthView v-else-if="!user" :busy="busy" :error="authError" @submit="authenticate" @clear-error="authError=''" />
  <div v-else class="app-shell">
    <a class="skip-link" href="#main-content">跳转到主要内容</a>
    <aside class="sidebar"><a class="brand" href="/" @click.prevent="navigate('overview')"><span class="brand-mark"><Icon name="voice" :size="21" /></span><span>喵飞<span class="brand-latin">MIAOFEI</span></span></a><span class="sidebar-label">我的工作空间</span><nav aria-label="主导航"><button v-for="item in nav" :key="item.key" :class="['nav-item',{active:tab===item.key}]" :aria-current="tab===item.key?'page':undefined" @click="navigate(item.key)"><Icon :name="item.icon" :size="19" /><span>{{ item.label }}</span><span v-if="tab===item.key" class="nav-active-dot"></span></button></nav><div class="sidebar-bottom"><div class="workspace-card"><span class="workspace-symbol"><Icon name="shield" :size="18" /></span><div><strong>个人工作空间</strong><span>您的内容，自成一方</span></div></div><span class="sidebar-version">MIAOFEI · CLOUD CONSOLE</span></div></aside>
    <div class="app-body"><header class="topbar"><div v-if="attention.length" class="attention-stack" role="status">
<span class="attention-stack-label">需要处理</span>
<button v-for="item in attention.slice(0, 3)" :key="item.runId" type="button" class="attention-chip" @click="openAttention(item)">
<span class="attention-dot" aria-hidden="true"></span>
<span class="attention-text">{{ item.customerName }} · {{ item.roomName }}</span>
<span class="attention-close" role="button" tabindex="0" aria-label="收起这条提示" @click.stop="dismissAttention(item.runId)" @keydown.enter.stop="dismissAttention(item.runId)">×</span>
</button>
<span v-if="attention.length > 3" class="attention-more">还有 {{ attention.length - 3 }} 间</span>
</div><span class="topbar-breadcrumb">工作空间 <span>/</span> <strong>{{ nav.find(item=>item.key===tab)?.label }}</strong></span><a class="mobile-brand" href="/" @click.prevent="navigate('overview')"><Icon name="voice" :size="23" /><strong>喵飞</strong></a><details class="account-menu"><summary><span class="avatar">{{ user.name?.slice(0,1) || '我' }}</span><span class="account-name">{{ user.name }}</span><Icon name="down" :size="12" /></summary><div class="account-popover"><strong>{{ user.name }}</strong><span>{{ user.email }}</span><div class="account-divider"></div><button :disabled="busy" @click="exportData"><Icon name="book" :size="17" />导出我的数据</button><button :disabled="busy" @click="logout"><Icon name="logout" :size="17" />{{ busy?'请稍候…':'退出登录' }}</button></div></details></header>
    <main id="main-content" class="main-content" tabindex="-1"><div v-if="error" class="error-banner" role="alert"><span>{{ error }}</span><button class="icon-button" aria-label="关闭提示" @click="error=''"><Icon name="close" :size="17" /></button></div>
      <Overview v-if="tab==='overview'" :user="user" :rooms="rooms" :devices="devices" :highlight-room-id="highlightRoomId" @create-room="openDialog('room',null,'overview')" @select-room="enterOverviewRoom" />
      <LiveControl v-else-if="tab==='live'" :platform-admin="user.platformAdmin" :account-tenant-id="user.tenantId" :room="room" :rooms="rooms" :devices="devices" @create-room="openDialog('room')" @edit-room="openDialog('room',$event)" @delete-room="openDialog('delete-room',$event)" @select-room="selectRoom" @open-configuration="openAdminConfiguration" />
      <ProfilesView v-else-if="tab==='voice'" :platform-admin="user.platformAdmin" :account-tenant-id="user.tenantId" :key="room?.id||'unavailable'" :room="room" :rooms="rooms" :missing-set="missingSet" @select-room="selectRoom" @create-room="openDialog('room')" @service-change="updateRoomService" />
      <BillingView v-else-if="tab==='billing'&&!user.platformAdmin" :key="user.id" />
      <AdminView ref="adminView" v-else-if="tab==='admin'&&user.platformAdmin" :target="adminLiveTarget||adminSettingsTarget" :robot-issuance="user?.features?.robotIssuance !== false" :live-mode="Boolean(adminLiveTarget)" :actor-user-id="user.id" @open-configuration="openAdminConfiguration" @open-live="openAdminLive" @close-live="closeAdminLive" />
      <footer class="workspace-footer"><span>喵飞 · 让表达出彩。</span><span><Icon name="shield" :size="13" />个人工作空间</span></footer>
    </main></div>
    <nav class="mobile-nav" aria-label="移动端主导航"><button v-for="item in nav" :key="item.key" :class="{active:tab===item.key}" :aria-current="tab===item.key?'page':undefined" @click="navigate(item.key)"><Icon :name="item.icon" :size="21" /><span>{{ item.label }}</span></button></nav>
    <Transition name="toast"><div v-if="notice" class="toast-message" role="status"><span><Icon name="check" :size="15" /></span>{{ notice }}</div></Transition>
    <Dialog v-if="dialog" :title="dialog.type==='room'?(dialog.item?'编辑直播组合':'一个新的现场。'):dialog.type==='point'?(dialog.item?'编辑播报内容':'写下您的讲述。'):dialog.type==='delete-room'?'删除这个直播组合？':dialog.type==='delete-asset'?'删除这份音频素材？':'删除这个播报点位？'" :subtitle="dialog.type==='room'?'先起个名字，其他的可以慢慢准备。':dialog.type==='point'?'准确的原始资料，是自然表达的起点。':''" @close="closeDialog">
      <form @submit.prevent="saveDialog"><template v-if="dialog.type==='room'"><label class="field"><span>组合名称</span><input v-model="form.name" autofocus required maxlength="80" placeholder="例如：展厅一号组合" :disabled="busy" /></label><label class="field"><span>直播间链接 <small>可选</small></span><input v-model="form.liveUrl" type="url" maxlength="2048" placeholder="https://live.douyin.com/… 或 https://live.kuaishou.com/u/…" :disabled="busy" /></label><p class="helper">支持抖音、快手。保存后可在直播控制开启弹幕回复。</p></template>
      <template v-else-if="dialog.type==='point'"><label class="field"><span>点位名称</span><input v-model="form.name" autofocus required maxlength="80" placeholder="例如：入口大厅" :disabled="busy" /></label><p class="helper field-helper">建议不超过 8 个汉字，方便设备屏幕显示。</p><label class="field"><span>播报原文 <small v-if="form.playMode==='mp3'">可选</small></span><textarea v-model="form.body" :required="form.playMode==='tts'" rows="6" maxlength="50000" placeholder="介绍这个点位的真实信息、特点与故事…" :disabled="busy" /></label><div class="form-grid"><label class="field"><span>播放方式</span><select v-model="form.playMode" :disabled="busy"><option value="tts">文字转语音（TTS）</option><option value="mp3">音频素材（MP3）</option></select></label><label class="field"><span>显示顺序</span><input v-model="form.sort" type="number" min="0" max="10000" required :disabled="busy" /></label></div><label v-if="form.playMode==='mp3'" class="field"><span>选择音频素材</span><select v-model="form.audioAssetId" required :disabled="busy"><option value="" disabled>{{ assets.length?'选择已上传的 MP3':'请先在音频素材中上传 MP3' }}</option><option v-for="asset in assets" :key="asset.id" :value="asset.id">{{ asset.name }}</option></select></label><label class="checkbox-label"><input v-model="form.enabled" type="checkbox" :disabled="busy" />启用这个点位</label></template>
      <template v-else><p class="delete-description">{{ dialog.type==='delete-room'?'将删除直播组合及其中的播报点位，此操作无法撤销。':dialog.type==='delete-asset'?'将永久删除这份音频，并解除所有点位对它的引用。相关点位需要重新选择素材。':'将删除这个点位及其原始资料，此操作无法撤销。' }}</p><div class="delete-target"><Icon :name="dialog.type==='delete-room'?'room':dialog.type==='delete-asset'?'voice':'book'" :size="20" /><strong>{{ dialog.item.name }}</strong></div></template>
      <p v-if="dialogError" class="form-error" role="alert">{{ dialogError }}</p><div class="dialog-actions"><button class="button secondary" type="button" :disabled="busy" @click="closeDialog">取消</button><button :class="['button',dialog.type.startsWith('delete')?'danger':'primary']" :disabled="busy" type="submit">{{ busy?'正在保存…':dialog.type.startsWith('delete')?'确认删除':'保存' }}<Icon v-if="!busy&&!dialog.type.startsWith('delete')" name="check" :size="16" /></button></div></form>
    </Dialog>
    <Dialog v-if="exportDialog" title="导出我的数据" @close="!busy&&(exportDialog=false)"><form @submit.prevent="runExport"><p class="helper">导出包含您的直播间资料与内容，不包含 API Key。</p><p v-if="error" class="form-error" role="alert">{{error}}</p><div class="dialog-actions"><button type="button" class="button secondary" :disabled="busy" @click="exportDialog=false;error=''">取消</button><button class="button primary" :disabled="busy">{{busy?'正在准备导出…':'确认导出'}}</button></div></form></Dialog>
  </div>
</template>
