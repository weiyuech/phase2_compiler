<script setup>
import { computed, ref, watch } from 'vue'
import RoomProgram from './RoomProgram.vue'
import LegacyTour from './LegacyTour.vue'
import BarrageSection from './BarrageSection.vue'
import RoomOutput from './RoomOutput.vue'
import Icon from './Icon.vue'
import { api } from '../api.js'

const props = defineProps({ room: Object, rooms: Array, devices: Array, platformAdmin: Boolean, accountTenantId: String, tenantId: String, customerName: String, scoped: Boolean })
const emit = defineEmits(['create-room', 'edit-room', 'delete-room', 'select-room', 'open-configuration', 'back'])
const adminTenantId = computed(() => props.tenantId || undefined)
const settingsTenantId = computed(() => props.platformAdmin && (props.scoped ? props.tenantId : props.accountTenantId))
const visibleFlow = ref('stationary')
const tourStatus = ref('读取中')
const tourRun = ref(null)
const tourDecisionBusy = ref('')
const tourDecisionError = ref('')
const tourCollapsed = ref(false)
const legacyBase = computed(() => props.room ? (adminTenantId.value
  ? `/admin/customers/${encodeURIComponent(adminTenantId.value)}/sets/${encodeURIComponent(props.room.id)}/legacy`
  : `/rooms/${encodeURIComponent(props.room.id)}/legacy`) : '')
const needsDecision = computed(() => tourRun.value?.phase === 'needs_decision')
async function decideTour(action) {
  if (!tourRun.value?.routeId || tourDecisionBusy.value) return
  tourDecisionBusy.value = action; tourDecisionError.value = ''
  try {
    await api(`${legacyBase.value}/routes/${encodeURIComponent(tourRun.value.routeId)}/control`,
      { method: 'POST', body: { action: 'decide', decision: action } })
    tourCollapsed.value = false
    if (action === 'stop') tourRun.value = null
  } catch (failure) { tourDecisionError.value = failure.message }
  finally { tourDecisionBusy.value = '' }
}
const outputState = ref({ target: 'robot', browserReady: false })
watch(() => props.room?.id, () => { visibleFlow.value = 'stationary'; tourStatus.value = '读取中' })
</script>

<template>
  <div class="view-enter live-control-page">
    <header class="page-heading"><div><div class="eyebrow">{{scoped?`${customerName||'客户'} · 直播控制`:'直播控制'}}</div><h1>准备这场直播</h1><p>选择播报路径；弹幕可独立开启。</p></div><button v-if="scoped" class="button secondary" @click="emit('back')">返回客户管理</button><button v-else class="button primary" @click="emit('create-room')"><Icon name="plus" :size="17" />新建直播间</button></header>
    <div v-if="!rooms.length" class="large-empty"><div class="empty-orbit"><Icon name="live" :size="38" /></div><h2>让第一场直播，有个家。</h2><p>创建直播组合后，分别准备定点播报与弹幕资料。</p><button class="button primary" @click="emit('create-room')">创建直播组合<Icon name="arrow" :size="17" /></button></div>
    <template v-else>
      <section class="room-toolbar"><label class="room-picker"><span>当前直播组合</span><select :value="room?.id" :disabled="scoped" @change="emit('select-room', $event.target.value)"><option v-for="item in rooms" :key="item.id" :value="item.id">{{ item.name }}</option></select></label><div class="toolbar-actions"><button v-if="settingsTenantId&&room" type="button" class="button secondary" @click="emit('open-configuration',{tenantId:settingsTenantId,roomId:room.id})"><Icon name="voice" :size="16" />模型与语音</button><button class="button subtle" @click="emit('edit-room', room)"><Icon name="edit" :size="16" />编辑</button><button v-if="!scoped" class="icon-button" aria-label="删除当前直播组合" @click="emit('delete-room', room)"><Icon name="trash" :size="17" /></button></div></section>

      <section v-if="needsDecision" class="tour-decision" aria-label="巡游等待处理">
        <template v-if="!tourCollapsed">
          <div class="tour-decision-head">
            <div><strong>机器人没有确认到达</strong><p>巡游停在这里，等你决定。不会自动继续。</p></div>
            <button type="button" class="icon-button" aria-label="收起提示" @click="tourCollapsed = true"><Icon name="close" :size="14" /></button>
          </div>
          <div class="tour-decision-actions">
            <button type="button" class="button secondary" :disabled="Boolean(tourDecisionBusy)" @click="decideTour('retry')">{{ tourDecisionBusy === 'retry' ? '正在重试…' : '重试导航' }}</button>
            <button type="button" class="button secondary" :disabled="Boolean(tourDecisionBusy)" @click="decideTour('play-in-place')">{{ tourDecisionBusy === 'play-in-place' ? '正在播放…' : '就地播放' }}</button>
            <button type="button" class="button secondary" :disabled="Boolean(tourDecisionBusy)" @click="decideTour('skip')">{{ tourDecisionBusy === 'skip' ? '正在跳过…' : '跳过此点位' }}</button>
            <button type="button" class="button danger" :disabled="Boolean(tourDecisionBusy)" @click="decideTour('stop')">{{ tourDecisionBusy === 'stop' ? '正在停止…' : '停止巡游' }}</button>
          </div>
          <p v-if="tourDecisionError" class="form-error" role="alert">{{ tourDecisionError }}</p>
        </template>
        <button v-else type="button" class="tour-decision-collapsed" @click="tourCollapsed = false"><span class="tour-decision-dot" aria-hidden="true"></span>巡游等待处理 · 点开查看</button>
      </section>

      <RoomOutput :key="`${adminTenantId||'own'}/${room?.id}`" :room="room" :tenant-id="adminTenantId" @state="outputState=$event" />

      <section class="flow-roadmap" aria-label="直播间播报路径"><button class="flow-road" :class="{active:visibleFlow==='stationary'}" :aria-pressed="visibleFlow==='stationary'" @click="visibleFlow='stationary'"><span class="flow-road-number">01</span><span><strong>定点</strong><small>原地循环讲解</small></span><span class="flow-road-state">可设置</span></button><button class="flow-road" :class="{active:visibleFlow==='tour'}" :aria-pressed="visibleFlow==='tour'" @click="visibleFlow='tour'"><span class="flow-road-number">02</span><span><strong>巡游</strong><small>路线 · 点位 · 过渡</small></span><span class="flow-road-state">{{tourStatus}}</span></button></section>

      <div class="live-workspace"><div class="live-road-column">
        <RoomProgram v-if="visibleFlow==='stationary'" :key="`${adminTenantId||'customer'}/${room?.id}`" :room="room" :tenant-id="adminTenantId" :output-target="outputState.target" :browser-ready="outputState.browserReady" />
        <LegacyTour v-show="visibleFlow==='tour'" :key="`${adminTenantId||'customer'}/${room?.id}`" :room="room" :tenant-id="adminTenantId" :platform-admin="platformAdmin" :scoped="scoped" @status="tourStatus=$event" @run="tourRun=$event" />
      </div><BarrageSection :key="`${adminTenantId||'customer'}/${room?.id}`" :room="room" :tenant-id="adminTenantId" :output-target="outputState.target" :browser-ready="outputState.browserReady" allow-room-edit @edit-room="emit('edit-room',room)" /></div>
    </template>
  </div>
</template>

<style scoped>
.tour-decision {
  display: grid; gap: 12px; margin: 0 0 16px; padding: 16px 17px;
  border: 1px solid #dcebfa; border-radius: 16px;
  background-color: #ffffff;
  background-image: radial-gradient(#dcebfa 1.5px, transparent 1.5px);
  background-size: 24px 24px;
  background-position: 0 0;
}
.tour-decision-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.tour-decision-head strong { display: block; font-size: 15px; font-weight: 550; color: #1d3550; }
.tour-decision-head p { margin: 4px 0 0; font-size: 13px; line-height: 1.6; color: #5b6b7d; }
.tour-decision-head .icon-button { flex: none; background: #eef5fd; color: #4a6b8a; }
.tour-decision-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.tour-decision-actions .button { font-size: 12px; }
.tour-decision-collapsed { display: inline-flex; align-items: center; gap: 7px; padding: 9px 12px; border-radius: 10px; border: 1px solid #dcebfa; background: #fff; color: #1d3550; font-size: 12px; font-weight: 500; }
.tour-decision-dot { width: 7px; height: 7px; border-radius: 50%; background: #5b9bd5; }
@media (max-width: 640px) {
  .tour-decision { padding: 13px 14px; border-radius: 14px; }
  .tour-decision-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .tour-decision-actions .button { width: 100%; font-size: 12px; }
  /* Three flow two-by-two; the destructive action always owns a full row. */
  .tour-decision-actions .button:nth-child(3),
  .tour-decision-actions .button.danger { grid-column: 1 / -1; }
}
</style>
