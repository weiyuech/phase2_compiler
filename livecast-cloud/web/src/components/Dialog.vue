<script setup>
import { ref, onMounted, onBeforeUnmount } from 'vue'
import Icon from './Icon.vue'
defineProps({ title: String, subtitle: String })
const emit = defineEmits(['close'])
const element = ref(null)
let previous
let previousOverflow
function keydown(event) {
  if (event.key === 'Escape') { event.preventDefault(); emit('close') }
  if (event.key !== 'Tab') return
  const items = [...element.value.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex="0"]')]
  if (!items.length) { event.preventDefault(); return }
  const first = items[0]; const last = items.at(-1)
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus() }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
}
onMounted(() => {
  previous = document.activeElement
  previousOverflow = document.body.style.overflow
  document.body.style.overflow = 'hidden'
  element.value.querySelector('[autofocus], input, button')?.focus()
})
onBeforeUnmount(() => { document.body.style.overflow = previousOverflow; previous?.focus() })
</script>
<template>
  <Teleport to="body"><div class="dialog-backdrop" @mousedown.self="emit('close')"><section ref="element" class="dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-title" @keydown="keydown">
    <button class="icon-button dialog-close" aria-label="关闭对话框" @click="emit('close')"><Icon name="close" /></button>
    <h2 id="dialog-title">{{ title }}</h2><p v-if="subtitle" class="muted dialog-description">{{ subtitle }}</p>
    <slot />
  </section></div></Teleport>
</template>
