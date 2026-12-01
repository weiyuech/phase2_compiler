<script setup>
import { computed } from 'vue'

const props = defineProps({
  assets: { type: Array, default: () => [] },
  modelValue: { type: Array, default: () => [] },
  disabled: Boolean,
  contentBase: { type: String, default: '' },
  emptyText: { type: String, default: '本直播间还没有音频。可先在定点讲解中上传 MP3。' },
})
const emit = defineEmits(['update:modelValue'])
const selected = computed(() => new Set(props.modelValue))

function toggle(id) {
  if (props.disabled) return
  const ids = selected.value.has(id)
    ? props.modelValue.filter(item => item !== id)
    : [...props.modelValue, id]
  emit('update:modelValue', ids)
}
</script>

<template>
  <div class="legacy-audio-picker">
    <div class="legacy-audio-summary">
      <span>房间音频</span>
      <small>已选 {{ modelValue.length }} 段 · 按勾选顺序使用</small>
    </div>
    <p v-if="!assets.length" class="legacy-audio-empty">{{ emptyText }}</p>
    <div v-else class="legacy-audio-list">
      <article v-for="asset in assets" :key="asset.id" class="legacy-audio-item" :class="{ selected: selected.has(asset.id) }">
        <label class="legacy-audio-choice">
          <input type="checkbox" :checked="selected.has(asset.id)" :disabled="disabled" @change="toggle(asset.id)">
          <span>
            <strong>{{ asset.name }}</strong>
            <small>MP3 · {{ Math.ceil((asset.size || 0) / 1024) }} KB</small>
          </span>
        </label>
        <audio controls preload="none" :src="`/api/v1${contentBase}/assets/${encodeURIComponent(asset.id)}/content`" :aria-label="`试听 ${asset.name}`" />
      </article>
    </div>
  </div>
</template>

<style scoped>
.legacy-audio-picker { display: grid; gap: 12px; }
.legacy-audio-summary { display: flex; align-items: center; justify-content: space-between; gap: 12px; font-size: 14px; font-weight: 600; }
.legacy-audio-summary small { color: #6e6e73; font-size: 13px; font-weight: 400; text-align: right; }
.legacy-audio-empty { margin: 0; padding: 16px; border-radius: 12px; background: #f5f5f7; color: #6e6e73; font-size: 14px; line-height: 1.6; }
.legacy-audio-list { display: grid; gap: 10px; max-height: 330px; overflow-y: auto; padding: 2px; }
.legacy-audio-item { overflow: hidden; border: 1px solid #e5e5ea; border-radius: 14px; background: #fff; }
.legacy-audio-item.selected { border-color: #8bbcf0; background: #f7fbff; }
.legacy-audio-choice { display: flex; align-items: center; gap: 12px; min-height: 58px; padding: 10px 12px; cursor: pointer; }
.legacy-audio-choice input { flex: none; width: 20px; height: 20px; margin: 0; padding: 0; accent-color: #0071e3; }
.legacy-audio-choice span { min-width: 0; }
.legacy-audio-choice strong, .legacy-audio-choice small { display: block; overflow-wrap: anywhere; }
.legacy-audio-choice strong { font-size: 14px; font-weight: 600; }
.legacy-audio-choice small { margin-top: 3px; color: #6e6e73; font-size: 13px; }
.legacy-audio-item audio { display: block; width: calc(100% - 24px); height: 44px; margin: 0 12px 12px; }
@media (max-width: 480px) {
  .legacy-audio-summary { align-items: flex-start; flex-direction: column; gap: 3px; }
  .legacy-audio-summary small { text-align: left; }
}
</style>
