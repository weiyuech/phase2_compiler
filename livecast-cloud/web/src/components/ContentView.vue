<script setup>
import Icon from './Icon.vue'

defineProps({ room: Object, rooms: Array })
const emit = defineEmits(['create-room', 'select-room', 'navigate'])
</script>

<template>
  <div class="view-enter content-placeholder"><header class="page-heading"><div><div class="eyebrow">CONTENT LIBRARY</div><h1>内容资料</h1><p>定点讲解和弹幕回答资料已分别放在直播控制中。</p></div></header>
    <section v-if="rooms.length" class="room-toolbar"><label class="room-picker"><span>所属直播间</span><select :value="room?.id" @change="emit('select-room',$event.target.value)"><option v-for="item in rooms" :key="item.id" :value="item.id">{{item.name}}</option></select></label></section>
    <div v-if="!rooms.length" class="large-empty"><Icon name="book" :size="35"/><h2>先创建一间直播间</h2><p>创建后即可在直播控制中准备定点和弹幕资料。</p><button class="button primary" @click="emit('create-room')">创建直播间</button></div>
    <div v-else class="panel flow-coming-soon"><span class="eyebrow">TOUR FLOW · CONTENT</span><div class="empty-orbit"><Icon name="room" :size="34" /></div><h2>巡游与点位正在开发中</h2><p>地图、路线、点位及过渡会在巡游流中重新整理。现有点位资料和音频仍保留在您的工作空间。</p><button class="button secondary" @click="emit('navigate','live')">返回直播控制<Icon name="arrow" :size="15" /></button></div>
  </div>
</template>
