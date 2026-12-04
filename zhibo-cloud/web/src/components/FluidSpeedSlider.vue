<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'

// A ribbon whose cross-section swells under the pointer and floats off the card.
// The geometry is rebuilt every animation frame from three springs, so the value
// is still a plain number: the parent only sees update/change events.
const props = defineProps({
  modelValue: { type: Number, default: 100 },
  min: { type: Number, default: 80 },
  max: { type: Number, default: 120 },
  step: { type: Number, default: 5 },
  disabled: Boolean,
  label: { type: String, default: '语速' },
})
const emit = defineEmits(['update:modelValue', 'change'])

const clamp = (value, low, high) => Math.min(high, Math.max(low, value))
const ratioOf = value => clamp((value - props.min) / (props.max - props.min), 0, 1)

const W = 720
const H = 84
const padX = 14
const baseY = 46
const segments = 96
const trackW = W - padX * 2
let serial = 0
const uid = `fluid${++serial}`

const live = ref(props.modelValue)
const progress = ref(ratioOf(props.modelValue))
const focus = ref(ratioOf(props.modelValue))
const lift = ref(0)
const wake = ref(0)
const hovered = ref(false)
const dragging = ref(false)
const stage = ref(null)

const current = { progress: progress.value, focus: focus.value, lift: 0 }
const velocity = { progress: 0, focus: 0, lift: 0 }
const target = { progress: current.progress, focus: current.focus, lift: 0 }
const SPRING = {
  progress: { stiffness: 380, damping: 30, mass: 0.5 },
  focus: { stiffness: 450, damping: 32, mass: 0.45 },
  lift: { stiffness: 320, damping: 24, mass: 0.55 },
}
const reduceMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

let raf = 0
let lastFrame = 0
let lastMove = { norm: 0, time: 0 }
let startValue = null

function settled() {
  return ['progress', 'focus', 'lift'].every(key => Math.abs(current[key] - target[key]) < 0.0005
    && Math.abs(velocity[key]) < 0.0005) && wake.value === 0
}
function publish() {
  progress.value = current.progress
  focus.value = current.focus
  lift.value = current.lift
}
function frame(now) {
  const dt = Math.min((now - lastFrame) / 1000, 0.05)
  lastFrame = now
  if (reduceMotion) {
    for (const key of ['progress', 'focus', 'lift']) { current[key] = target[key]; velocity[key] = 0 }
    wake.value = 0
  } else {
    for (const key of ['progress', 'focus', 'lift']) {
      const { stiffness, damping, mass } = SPRING[key]
      const force = -stiffness * (current[key] - target[key]) - damping * velocity[key]
      velocity[key] += (force / mass) * dt
      current[key] += velocity[key] * dt
    }
    wake.value *= Math.pow(0.86, dt * 60)
    if (Math.abs(wake.value) < 0.001) wake.value = 0
  }
  publish()
  if (settled()) {
    for (const key of ['progress', 'focus', 'lift']) { current[key] = target[key]; velocity[key] = 0 }
    publish()
    raf = 0
    return
  }
  raf = requestAnimationFrame(frame)
}
function wakeUp() {
  if (raf) return
  lastFrame = performance.now()
  raf = requestAnimationFrame(frame)
}

function setValue(next) {
  if (next === live.value) return
  live.value = next
  target.progress = ratioOf(next)
  if (!hovered.value && !dragging.value) target.focus = target.progress
  emit('update:modelValue', next)
  wakeUp()
}
watch(() => props.modelValue, value => {
  live.value = value
  target.progress = ratioOf(value)
  if (!hovered.value && !dragging.value) target.focus = target.progress
  wakeUp()
})
watch([hovered, dragging, () => props.disabled], () => {
  target.lift = props.disabled ? 0 : dragging.value ? 1 : hovered.value ? 0.62 : 0
  if (!hovered.value && !dragging.value) target.focus = target.progress
  wakeUp()
})
onBeforeUnmount(() => { if (raf) cancelAnimationFrame(raf); raf = 0 })

function normAt(event) {
  const rect = stage.value?.getBoundingClientRect()
  if (!rect?.width) return 0
  return clamp((event.clientX - rect.left) / rect.width, 0, 1)
}
function valueAt(norm) {
  const raw = props.min + norm * (props.max - props.min)
  return clamp(Math.round(raw / props.step) * props.step, props.min, props.max)
}
function onPointerDown(event) {
  if (props.disabled) return
  event.preventDefault()
  stage.value?.focus({ preventScroll: true })
  stage.value?.setPointerCapture?.(event.pointerId)
  dragging.value = true
  startValue = live.value
  const norm = normAt(event)
  lastMove = { norm, time: performance.now() }
  target.focus = norm
  setValue(valueAt(norm))
  wakeUp()
}
function onPointerMove(event) {
  if (props.disabled) return
  // A card can appear under a still pointer, so entering is also inferred from
  // movement instead of relying on pointerenter alone.
  hovered.value = true
  const norm = normAt(event)
  const now = performance.now()
  const dt = Math.max(8, now - lastMove.time)
  const instant = clamp(((norm - lastMove.norm) / dt) * 18, -0.18, 0.18)
  wake.value = wake.value * 0.5 + instant * 0.5
  lastMove = { norm, time: now }
  target.focus = norm
  if (dragging.value) setValue(valueAt(norm))
  wakeUp()
}
function onPointerUp() {
  if (!dragging.value) return
  dragging.value = false
  if (startValue !== null && live.value !== startValue) emit('change', live.value)
  startValue = null
  if (!hovered.value) target.focus = target.progress
  wakeUp()
}
function onEnter() {
  if (props.disabled) return
  hovered.value = true
}
function onLeave() {
  hovered.value = false
  if (dragging.value) return
  target.focus = target.progress
  wakeUp()
}
function onKeydown(event) {
  if (props.disabled) return
  const delta = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[event.key]
  let next = null
  if (delta !== undefined) next = clamp(live.value + delta * props.step, props.min, props.max)
  else if (event.key === 'Home') next = props.min
  else if (event.key === 'End') next = props.max
  else if (event.key === 'PageUp') next = clamp(live.value + props.step * 5, props.min, props.max)
  else if (event.key === 'PageDown') next = clamp(live.value - props.step * 5, props.min, props.max)
  if (next === null) return
  event.preventDefault()
  if (next === live.value) return
  setValue(next)
  emit('change', next)
}

// Geometry: a gaussian bell at the focus point, widened and lifted by the spring.
const points = computed(() => {
  const bell = focus.value, height = lift.value, drift = wake.value
  const result = []
  for (let index = 0; index <= segments; index++) {
    const t = index / segments
    const x = padX + t * trackW
    const distance = t - bell
    const skewed = distance + drift * 0.35 * Math.exp(-distance * distance * 18)
    const sigma = 0.088 + height * 0.018
    const primary = Math.exp(-(skewed * skewed) / (2 * sigma * sigma))
    const ripple = Math.cos(skewed * 26) * Math.exp(-(skewed * skewed) / (2 * 0.14 * 0.14)) * 0.12
    const z = Math.max(0, (primary + ripple) * height)
    const y = baseY - z * 15.5
    const halfThick = 2.3 + z * 5.6
    result.push({ x, y, halfThick, z, shadowY: y + 2 + z * 17, shadowHalfThick: halfThick * (1 + z * 0.55) })
  }
  return result
})
function ribbonPath(pts, shadow) {
  const top = [], bottom = []
  for (let index = 0; index < pts.length; index++) {
    const point = pts[index]
    const centerY = shadow ? point.shadowY : point.y
    const half = shadow ? point.shadowHalfThick : point.halfThick
    const previous = pts[Math.max(0, index - 1)], next = pts[Math.min(pts.length - 1, index + 1)]
    const dx = next.x - previous.x || 1
    const dy = shadow ? next.shadowY - previous.shadowY : next.y - previous.y
    const length = Math.hypot(dx, dy) || 1
    const nx = -dy / length, ny = dx / length
    top.push(`${(point.x + nx * half).toFixed(2)},${(centerY + ny * half).toFixed(2)}`)
    bottom.unshift(`${(point.x - nx * half).toFixed(2)},${(centerY - ny * half).toFixed(2)}`)
  }
  return `M ${top[0]} L ${top.slice(1).join(' L ')} L ${bottom.join(' L ')} Z`
}
const ribbon = computed(() => ribbonPath(points.value, false))
const shadowRibbon = computed(() => ribbonPath(points.value, true))
const highlight = computed(() => points.value.map((point, index) => {
  const previous = points.value[Math.max(0, index - 1)], next = points.value[Math.min(points.value.length - 1, index + 1)]
  const dx = next.x - previous.x || 1
  const dy = next.y - previous.y
  const length = Math.hypot(dx, dy) || 1
  const offset = point.halfThick * 0.42
  return `${index === 0 ? 'M' : 'L'} ${(point.x + (-dy / length) * offset).toFixed(2)},${(point.y + (dx / length) * offset).toFixed(2)}`
}).join(' '))
const clipX = computed(() => padX + progress.value * trackW)
const activePoint = computed(() => points.value[Math.min(segments, Math.max(0, Math.round(progress.value * segments)))])
const centerPoint = computed(() => points.value[Math.round(segments * 0.5)])
const atStandard = computed(() => live.value === 100)
const glowStyle = computed(() => ({
  opacity: lift.value * 0.75,
  background: `radial-gradient(180px 36px at ${(focus.value * 100).toFixed(2)}% 42%, rgba(165,180,252,0.22), rgba(196,181,253,0.08) 55%, transparent 85%)`,
}))
</script>

<template>
  <div :class="['fluid-speed', { 'is-disabled': disabled, 'is-dragging': dragging }]">
    <div ref="stage" class="fluid-stage" role="slider" :tabindex="disabled ? -1 : 0"
      :aria-valuemin="min" :aria-valuemax="max" :aria-valuenow="live" :aria-valuetext="`${live}%`"
      :aria-label="label" :aria-disabled="disabled"
      @pointerdown="onPointerDown" @pointermove="onPointerMove" @pointerup="onPointerUp"
      @pointercancel="onPointerUp" @pointerenter="onEnter" @pointerleave="onLeave" @keydown="onKeydown">
      <div class="fluid-glow" :style="glowStyle"></div>
      <svg :viewBox="`0 0 ${W} ${H}`" preserveAspectRatio="none" class="fluid-svg" aria-hidden="true">
        <defs>
          <linearGradient :id="`${uid}-fill`" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stop-color="#7DD3FC" />
            <stop offset="48%" stop-color="#818CF8" />
            <stop offset="100%" stop-color="#C084FC" />
          </linearGradient>
          <linearGradient :id="`${uid}-track`" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stop-color="#CBD5E1" stop-opacity="0.65" />
            <stop offset="100%" stop-color="#E2E8F0" stop-opacity="0.55" />
          </linearGradient>
          <radialGradient :id="`${uid}-peak`" :cx="`${(focus * 100).toFixed(2)}%`" cy="38%" r="22%">
            <stop offset="0%" stop-color="#FFFFFF" :stop-opacity="0.75 * lift" />
            <stop offset="50%" stop-color="#E0E7FF" :stop-opacity="0.28 * lift" />
            <stop offset="100%" stop-color="#818CF8" stop-opacity="0" />
          </radialGradient>
          <filter :id="`${uid}-blur`" x="-15%" y="-40%" width="130%" height="220%">
            <feGaussianBlur stdDeviation="5" />
          </filter>
          <filter :id="`${uid}-rim`" x="-10%" y="-30%" width="120%" height="160%">
            <feGaussianBlur stdDeviation="0.8" />
          </filter>
          <clipPath :id="`${uid}-clip`">
            <rect x="0" y="0" :width="clipX" :height="H" />
          </clipPath>
        </defs>
        <path :d="shadowRibbon" fill="rgba(99,102,241,0.24)" :style="{ opacity: 0.15 + lift * 0.75 }" :filter="`url(#${uid}-blur)`" />
        <path :d="ribbon" :fill="`url(#${uid}-track)`" />
        <g :clip-path="`url(#${uid}-clip)`">
          <path :d="ribbon" :fill="`url(#${uid}-fill)`" />
          <path :d="ribbon" :fill="`url(#${uid}-peak)`" />
        </g>
        <path :d="highlight" fill="none" stroke="rgba(255,255,255,0.85)" :stroke-width="1.1 + lift * 0.9"
          stroke-linecap="round" :filter="`url(#${uid}-rim)`" :style="{ opacity: 0.45 + lift * 0.5 }" />
        <g v-if="centerPoint" :transform="`translate(${centerPoint.x}, ${centerPoint.y})`">
          <circle v-if="atStandard" :r="5.5 + lift * 2" fill="rgba(255,255,255,0.45)" />
          <circle :r="atStandard ? 2.2 : 1.5"
            :fill="atStandard ? '#FFFFFF' : progress >= 0.5 ? 'rgba(255,255,255,0.65)' : 'rgba(148,163,184,0.65)'" />
        </g>
        <g v-if="activePoint" :transform="`translate(${activePoint.x}, ${activePoint.y})`" :style="{ opacity: 0.75 + lift * 0.25 }">
          <circle :r="6 + activePoint.z * 7" fill="rgba(255,255,255,0.35)" />
          <circle :r="2.4 + activePoint.z * 2.4" fill="#FFFFFF" />
        </g>
      </svg>
    </div>
    <div class="fluid-scale"><span>慢</span><span>快</span></div>
  </div>
</template>

<style scoped>
.fluid-speed{display:grid;gap:2px;min-width:0}
.fluid-stage{position:relative;height:54px;display:flex;align-items:center;cursor:pointer;touch-action:none;outline:none;border-radius:10px}
.fluid-stage:focus-visible{box-shadow:0 0 0 3px #5c86b826}
.fluid-glow{position:absolute;left:0;right:0;top:4px;bottom:4px;border-radius:12px;pointer-events:none;transition:opacity .25s ease}
.fluid-svg{width:100%;height:76px;overflow:visible;pointer-events:none;display:block}
.fluid-scale{display:flex;justify-content:space-between;padding:0 2px;font-size:11px;line-height:1;color:#9aa1ab}
.fluid-speed.is-disabled{opacity:.55}
.fluid-speed.is-disabled .fluid-stage{cursor:default}
@media (prefers-reduced-motion: reduce){.fluid-glow{transition:none}}
</style>
