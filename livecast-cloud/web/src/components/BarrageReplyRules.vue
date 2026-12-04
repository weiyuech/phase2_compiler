<script setup>
import { computed, reactive, watch } from 'vue'

const props = defineProps({
  rules: Object,
  disabled: Boolean,
  saving: Boolean,
  // Which audience levels this room's platform actually publishes. Douyin reports
  // both; Kuaishou reports neither, so offering the toggles there would be a dead
  // switch that silently discards every comment.
  levels: { type: Object, default: () => ({ honor: true, fan: true }) },
  platformLabel: { type: String, default: '' },
})
const emit = defineEmits(['save'])

const defaults = { intervalMinutes: 3, limit: 3, honorAbove: null, fanAbove: null }
const draft = reactive({ ...defaults })
const keys = Object.keys(defaults)
const thresholds = [
  { key: 'honorAbove', label: '荣誉等级', capability: 'honor' },
  { key: 'fanAbove', label: '粉丝团等级', capability: 'fan' },
]
// Only a known platform can say a level is unavailable. A room with no saved link
// yet is unknown, not level-less, so its controls stay as they were.
const lacks = field => Boolean(props.platformLabel) && props.levels?.[field.capability] === false
const available = computed(() => thresholds.filter(field => !lacks(field)))
const unavailable = computed(() => thresholds.filter(lacks))
// A threshold saved while the room pointed at a platform that reports levels is kept
// in the database, so switching back restores it. Say so instead of silently hiding it.
const storedUnavailable = computed(() => unavailable.value.some(field => props.rules?.[field.key] != null))
const unavailableNote = computed(() => {
  const names = unavailable.value.map(field => field.label).join('和')
  const where = props.platformLabel ? `${props.platformLabel}直播间` : '当前直播间'
  return `${where}不提供${names}，无法按等级筛选。`
    + (storedUnavailable.value ? '已保存的等级设置会保留，换回抖音后继续生效。' : '')
})
const current = key => props.rules?.[key] ?? defaults[key]
watch(keys.map(key => () => current(key)), () => {
  for (const key of keys) draft[key] = current(key)
}, { immediate: true })

const locked = computed(() => props.disabled || props.saving)
const changed = computed(() => keys.some(key => draft[key] !== current(key)))

function save() {
  if (!locked.value && changed.value) emit('save', { ...draft })
}
</script>

<template>
  <form class="reply-rules" @submit.prevent="save">
    <fieldset :disabled="locked">
      <legend>弹幕回复频率</legend>
      <div class="frequency">
        <label>每隔 <span class="unit-input">
          <input v-model.number="draft.intervalMinutes" aria-label="间隔分钟数，0 到 60" type="number" inputmode="numeric" min="0" max="60" step="1" required>
          分钟
        </span></label>
        <label>每批最多回复 <span class="unit-input">
          <input v-model.number="draft.limit" aria-label="每批最多回复条数，1 到 10" type="number" inputmode="numeric" min="1" max="10" step="1" required>
          条
        </span></label>
      </div>
      <p class="rule-hint">0 分钟即到即回复</p>
    </fieldset>
    <fieldset :disabled="locked">
      <legend>观众等级筛选</legend>
      <p v-if="available.length" class="rule-hint">只回复等级高于所设数值的观众。{{ available.length > 1 ? '同时开启两项时，两项都须满足。' : '' }}</p>
      <p v-if="unavailable.length" class="rule-hint">{{ unavailableNote }}</p>
      <div v-for="field in available" :key="field.key" class="threshold">
        <label class="toggle-label">
          <input type="checkbox" :checked="draft[field.key] !== null" @change="draft[field.key] = $event.target.checked ? 0 : null">
          {{ field.label }}
        </label>
        <label v-if="draft[field.key] !== null" class="unit-input">
          高于 <input v-model.number="draft[field.key]" :aria-label="field.label + '必须高于的数值，0 到 100'" type="number" inputmode="numeric" min="0" max="100" step="1" required> 级
        </label>
        <span v-else class="rule-hint">不限</span>
      </div>
    </fieldset>
    <div class="rules-footer">
      <button class="button primary" type="submit" :disabled="locked || !changed">{{ saving ? '正在保存…' : '保存回复设置' }}</button>
      <span v-if="disabled" class="rule-hint">关闭弹幕回复后可修改。</span>
    </div>
  </form>
</template>

<style scoped>
.reply-rules{display:grid;gap:18px;margin-top:20px;padding-top:18px;border-top:1px solid #e8e8ed;color:#31353b}
.reply-rules fieldset{min-width:0;border:0;padding:0;margin:0}
.reply-rules legend{float:none;padding:0;margin:0 0 8px;font-size:14px;font-weight:650}
.reply-rules label,.rule-hint{font-size:13px;line-height:1.55}
.frequency,.frequency label,.unit-input,.toggle-label,.rules-footer{display:flex;align-items:center;gap:8px}
.frequency,.rules-footer{flex-wrap:wrap;column-gap:16px}
.reply-rules input[type=number]{width:4.6em;min-height:42px;margin:0;padding:7px;border:1px solid #b8c2cc;border-radius:8px;background:#fff;color:#202a35;font:inherit;font-size:16px;text-align:center}
.rule-hint{margin:0;color:#5b6068}
.threshold{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:4px 14px;min-height:48px;border-bottom:1px solid #eceef1}
.threshold:first-of-type{margin-top:7px}
.toggle-label{min-height:44px;cursor:pointer}
.toggle-label input{width:18px;height:18px;margin:0;accent-color:var(--blue)}
.reply-rules :focus-visible{outline:2px solid var(--blue);outline-offset:2px}
.reply-rules button{min-height:42px}
.reply-rules :disabled{cursor:default}
.reply-rules input:disabled{background:#f3f4f6}
</style>
