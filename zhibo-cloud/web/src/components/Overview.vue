<script setup>
import { nextTick, ref, watch } from 'vue'
import Icon from './Icon.vue'
import DeviceHub from './DeviceHub.vue'

const props = defineProps({ user: Object, rooms: Array, devices: Array, highlightRoomId: String })
const emit = defineEmits(['create-room', 'select-room'])
const createButton = ref(null)
const roomButtons = new Map()
const guide = ref('')

function startGuide() {
  guide.value = 'create'
  nextTick(() => {
    createButton.value?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    createButton.value?.focus({ preventScroll: true })
  })
}

function enterRoom(id) {
  guide.value = ''
  emit('select-room', id)
}

watch(() => props.highlightRoomId, async id => {
  if (!id) return
  guide.value = 'room'
  await nextTick()
  const button = roomButtons.get(id)
  button?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  button?.focus({ preventScroll: true })
})
</script>

<template>
  <div class="view-enter overview-page">
    <header class="page-heading">
      <div><h1>{{ user.name }}，您好。</h1><p>让每一场直播，都从这里开始。</p></div>
      <button ref="createButton" :class="['button','primary','overview-create',{ 'guided-glow': guide === 'create' }]" @click="emit('create-room')"><Icon name="plus" :size="18" />新建直播组合</button>
    </header>

    <section class="overview-hero">
      <div class="hero-copy"><h2>好的表达。<br>值得被听见。</h2><p>整理内容，选择声音，连接您的设备。<br>让每一次讲述，都有自己的节奏。</p><button class="button dark" @click="startGuide">开启直播准备<Icon name="arrow" :size="17" /></button></div>
      <div class="hero-art" aria-hidden="true"><div class="art-disc disc-back"></div><div class="art-disc disc-front"><div class="art-wave"><i v-for="n in 7" :key="n" :style="{'--n': n}"></i></div><span>MIAOFEI</span></div><div class="art-shadow"></div><span class="art-caption">A LITTLE SPACE.<br>FOR A BIGGER VOICE.</span></div>
    </section>

    <section class="section-block" aria-label="我的直播组合">
      <div class="section-title"><div><h2>我的直播组合</h2><p>每个组合都有独立的内容与声音。</p></div><span class="overview-room-count">{{ rooms.length }} 个组合</span></div>
      <div v-if="!rooms.length" class="empty-room-card"><span class="empty-icon"><Icon name="room" :size="26" /></span><div><h3>还没有直播组合</h3><p>新建一个组合，开始准备这场直播。</p></div></div>
      <div v-else class="room-grid"><button v-for="(room,index) in rooms" :key="room.id" :ref="el => { if (el) roomButtons.set(room.id, el); else roomButtons.delete(room.id) }" :class="['room-card',{ 'guided-glow': guide === 'room' && highlightRoomId === room.id }]" @click="enterRoom(room.id)"><span class="room-card-top"><span class="room-number">{{ String(index + 1).padStart(2,'0') }}</span><Icon name="arrow" :size="19" /></span><h3>{{ room.name }}</h3><p>进入直播控制，继续准备</p></button></div>
    </section>
    <DeviceHub v-if="user?.features?.robotIssuance !== false" :key="user.id" :rooms="rooms" :platform-admin="user.platformAdmin" :account-tenant-id="user.tenantId" :account-name="user.name" @create-room="emit('create-room')" />
    <span class="visually-hidden" aria-live="polite">{{ guide === 'create' ? '新建直播组合按钮已高亮' : guide === 'room' ? '新建的直播组合已高亮' : '' }}</span>
  </div>
</template>
