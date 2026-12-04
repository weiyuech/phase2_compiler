<script setup>
import { onBeforeUnmount, onBeforeUpdate } from 'vue'
import Icon from './Icon.vue'
const props = defineProps({ assets: Array, busy: Boolean })
const emit = defineEmits(['choose', 'delete'])
const audioNodes = new Map()
const audioRefs = new Map()
function releaseAudio(element){
  if(!element)return
  try{element.pause()}catch{}
  element.removeAttribute('src')
  try{element.load()}catch{}
}
function audioRef(id){
  if(!audioRefs.has(id))audioRefs.set(id,element=>{
    const previous=audioNodes.get(id)
    if(previous&&previous!==element)releaseAudio(previous)
    if(element)audioNodes.set(id,element)
    else{audioNodes.delete(id);audioRefs.delete(id)}
  })
  return audioRefs.get(id)
}
function requestDelete(asset){
  // Keep the source available if the confirmation is cancelled, but stop preview now.
  try{audioNodes.get(asset.id)?.pause()}catch{}
  emit('delete',asset)
}
onBeforeUpdate(()=>{
  const retained=new Set((props.assets||[]).map(asset=>asset.id))
  for(const [id,element] of audioNodes){
    if(!retained.has(id)){releaseAudio(element);audioNodes.delete(id);audioRefs.delete(id)}
  }
})
onBeforeUnmount(()=>{
  for(const element of audioNodes.values())releaseAudio(element)
  audioNodes.clear();audioRefs.clear()
})
function duration(ms){const seconds=Math.round((ms||0)/1000);return `${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`}
</script>
<template>
  <section class="audio-library" aria-label="音频素材库"><div class="audio-spec"><Icon name="info" :size="16" /><span>上传 MP3 · 16 kHz · 单声道 · 最长 60 秒 · 最大 5 MB</span></div><div v-if="busy" class="inline-loading" role="status"><span class="spinner"></span>正在上传并检查音频…</div><div v-if="!assets.length" class="large-empty compact"><div class="empty-orbit"><Icon name="voice" :size="32" /></div><h2>让熟悉的声音，随时就绪。</h2><p>上传预录音频，为播报点位添加自己的声音。<br>素材仅保存在您的个人工作空间。</p><button class="button secondary" :disabled="busy" @click="emit('choose')">上传第一份音频<Icon name="plus" :size="16" /></button></div><div v-else class="asset-grid"><article v-for="asset in assets" :key="asset.id" class="asset-card" :class="{'asset-card-static':asset.insertable===false}"><div class="asset-card-heading"><span class="asset-icon"><Icon name="voice" :size="21" /></span><div><h3>{{ asset.name }}</h3><p>{{ duration(asset.durationMs) }} <span>·</span> {{ ((asset.size||0)/1024).toFixed(0) }} KB <span>·</span> MP3 <span class="asset-tag" :class="asset.insertable===false?'asset-tag-off':'asset-tag-ok'">{{ asset.insertable===false?'不可插播':'可插播' }}</span></p></div><button class="icon-button" :disabled="busy" :aria-label="`删除音频${asset.name}`" @click="requestDelete(asset)"><Icon name="trash" :size="17" /></button></div><audio :ref="audioRef(asset.id)" controls preload="none" :src="`/api/v1/assets/${encodeURIComponent(asset.id)}/content`" :aria-label="`试听${asset.name}`">您的浏览器不支持音频播放。</audio><div class="asset-card-footer"><span>仅在当前浏览器试听</span><a :href="`/api/v1/assets/${encodeURIComponent(asset.id)}/content`" :download="asset.name" class="text-button">下载素材<Icon name="arrow" :size="13" /></a></div></article></div></section>
</template>
