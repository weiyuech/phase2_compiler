<script setup>
import {computed,ref,watch,onMounted,onBeforeUnmount} from 'vue'
import {api} from '../api.js'
import ConnectionEditor from './ConnectionEditor.vue'
import Icon from './Icon.vue'
const props=defineProps({room:Object,rooms:Array,missingSet:Boolean,platformAdmin:Boolean,accountTenantId:String}),emit=defineEmits(['select-room','create-room','service-change'])
const adminTenantId=computed(()=>props.platformAdmin&&props.accountTenantId?props.accountTenantId:undefined)
const service=ref(null),loading=ref(false),error=ref('');let epoch=0,controller
async function load(){const e=++epoch;controller?.abort();controller=new AbortController();error.value='';if(!props.room)return;const initial=!service.value;loading.value=initial;try{const r=await api(`/rooms/${encodeURIComponent(props.room.id)}/service`,{signal:controller.signal});if(e!==epoch)return;service.value=r;emit('service-change',r)}catch(err){if(e===epoch&&err.name!=='AbortError')error.value=err.message}finally{if(e===epoch)loading.value=false}}
watch(()=>`${props.accountTenantId||''}/${props.platformAdmin}/${props.room?.id||''}`,()=>{service.value=null;load()},{immediate:true});function visible(){if(document.visibilityState==='visible')load()}
onMounted(()=>document.addEventListener('visibilitychange',visible));onBeforeUnmount(()=>{epoch++;controller?.abort();document.removeEventListener('visibilitychange',visible)})
</script>
<template><div class="view-enter set-settings"><header class="page-heading"><div><div class="eyebrow">直播间设置</div><h1>模型与语音</h1><p>为每间直播间安排讲解和弹幕的声音。</p></div></header><section v-if="rooms.length" class="set-context"><label class="room-picker"><span>直播间</span><select :value="room?.id||''" @change="emit('select-room',$event.target.value)"><option v-if="!room" disabled value="">选择您的直播间</option><option v-for="r in rooms" :key="r.id" :value="r.id">{{r.name}}</option></select></label></section>
<div v-if="!room" class="large-empty"><Icon name="voice" :size="35"/><h2>{{missingSet?'无法访问这个直播间。':'一个直播间，一套专属设置。'}}</h2><p>请选择您的直播间，或先创建一间。</p><button v-if="!rooms.length" class="button primary" @click="emit('create-room')">创建直播间</button></div><p v-if="error" class="error-banner" role="alert">{{error}} <button class="text-button" @click="load">重新检查</button></p><p v-if="loading" class="inline-loading">正在读取…</p>
<template v-else-if="service"><ConnectionEditor :editable="Boolean(adminTenantId||service.byokEnabled)" :key="`${adminTenantId||'customer'}/${room.id}/${service.revision}`" :room="room" :tenant-id="adminTenantId" :internal="Boolean(adminTenantId)" @changed="load"/></template></div></template>
