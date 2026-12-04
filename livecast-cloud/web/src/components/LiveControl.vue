<script setup>
import { computed, ref, watch } from 'vue'
import RoomProgram from './RoomProgram.vue'
import LegacyTour from './LegacyTour.vue'
import BarrageSection from './BarrageSection.vue'
import RoomOutput from './RoomOutput.vue'
import Icon from './Icon.vue'

const props = defineProps({ room: Object, rooms: Array, devices: Array, platformAdmin: Boolean, accountTenantId: String, tenantId: String, customerName: String, scoped: Boolean })
const emit = defineEmits(['create-room', 'edit-room', 'delete-room', 'select-room', 'open-configuration', 'back'])
const adminTenantId = computed(() => props.tenantId || undefined)
const settingsTenantId = computed(() => props.platformAdmin && (props.scoped ? props.tenantId : props.accountTenantId))
const visibleFlow = ref('stationary')
const tourStatus = ref('读取中')
const outputState = ref({ target: 'robot', browserReady: false })
watch(() => props.room?.id, () => { visibleFlow.value = 'stationary'; tourStatus.value = '读取中' })
</script>

<template>
  <div class="view-enter live-control-page">
    <header class="page-heading"><div><div class="eyebrow">{{scoped?`${customerName||'客户'} · 直播控制`:'直播控制'}}</div><h1>准备这场直播</h1><p>选择播报路径；弹幕可独立开启。</p></div><button v-if="scoped" class="button secondary" @click="emit('back')">返回客户管理</button><button v-else class="button primary" @click="emit('create-room')"><Icon name="plus" :size="17" />新建直播间</button></header>
    <div v-if="!rooms.length" class="large-empty"><div class="empty-orbit"><Icon name="live" :size="38" /></div><h2>让第一场直播，有个家。</h2><p>创建直播组合后，分别准备定点播报与弹幕资料。</p><button class="button primary" @click="emit('create-room')">创建直播组合<Icon name="arrow" :size="17" /></button></div>
    <template v-else>
      <section class="room-toolbar"><label class="room-picker"><span>当前直播组合</span><select :value="room?.id" :disabled="scoped" @change="emit('select-room', $event.target.value)"><option v-for="item in rooms" :key="item.id" :value="item.id">{{ item.name }}</option></select></label><div class="toolbar-actions"><button v-if="settingsTenantId&&room" type="button" class="button secondary" @click="emit('open-configuration',{tenantId:settingsTenantId,roomId:room.id})"><Icon name="voice" :size="16" />模型与语音</button><button class="button subtle" @click="emit('edit-room', room)"><Icon name="edit" :size="16" />编辑</button><button v-if="!scoped" class="icon-button" aria-label="删除当前直播组合" @click="emit('delete-room', room)"><Icon name="trash" :size="17" /></button></div></section>

      <RoomOutput :key="`${adminTenantId||'own'}/${room?.id}`" :room="room" :tenant-id="adminTenantId" @state="outputState=$event" />

      <section class="flow-roadmap" aria-label="直播间播报路径"><button class="flow-road" :class="{active:visibleFlow==='stationary'}" :aria-pressed="visibleFlow==='stationary'" @click="visibleFlow='stationary'"><span class="flow-road-number">01</span><span><strong>定点</strong><small>原地循环讲解</small></span><span class="flow-road-state">可设置</span></button><button class="flow-road" :class="{active:visibleFlow==='tour'}" :aria-pressed="visibleFlow==='tour'" @click="visibleFlow='tour'"><span class="flow-road-number">02</span><span><strong>巡游</strong><small>路线 · 点位 · 过渡</small></span><span class="flow-road-state">{{tourStatus}}</span></button></section>

      <div class="live-workspace"><div class="live-road-column">
        <RoomProgram v-if="visibleFlow==='stationary'" :key="`${adminTenantId||'customer'}/${room?.id}`" :room="room" :tenant-id="adminTenantId" :output-target="outputState.target" :browser-ready="outputState.browserReady" />
        <LegacyTour v-show="visibleFlow==='tour'" :key="`${adminTenantId||'customer'}/${room?.id}`" :room="room" :tenant-id="adminTenantId" :platform-admin="platformAdmin" :scoped="scoped" @status="tourStatus=$event" />
      </div><BarrageSection :key="`${adminTenantId||'customer'}/${room?.id}`" :room="room" :tenant-id="adminTenantId" :output-target="outputState.target" :browser-ready="outputState.browserReady" allow-room-edit @edit-room="emit('edit-room',room)" /></div>
    </template>
  </div>
</template>
