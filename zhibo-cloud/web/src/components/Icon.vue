<script setup>
defineProps({ name: { type: String, default: 'grid' }, size: { type: [Number, String], default: 20 } })
const paths = {
  beans: ['M19 4c4 4 1 12-5 16-4 3-9 1-10-3C2 11 9 2 15 2c2 0 3 1 4 2Z', 'M16 5c-5 1-3 5-5 8-1 2-3 3-5 3'],
  grid: ['M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z'],
  live: ['M5 8a7 7 0 0 0 0 8M19 8a7 7 0 0 1 0 8M2 5a11 11 0 0 0 0 14M22 5a11 11 0 0 1 0 14', 'M12 9v6'],
  book: ['M3 4h6a4 4 0 0 1 3 1.4A4 4 0 0 1 15 4h6v16h-6a4 4 0 0 0-3 1 4 4 0 0 0-3-1H3zM12 6v14'],
  voice: ['M4 9v6M8 5v14M12 2v20M16 6v12M20 9v6'],
  arrow: ['M5 12h14M13 6l6 6-6 6'],
  plus: ['M12 5v14M5 12h14'],
  close: ['M6 6l12 12M18 6 6 18'],
  chevron: ['m9 5 7 7-7 7'],
  down: ['m6 9 6 6 6-6'],
  shield: ['m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6z', 'm8 12 3 3 5-6'],
  check: ['m5 12 4 4L19 6'],
  logout: ['M9 4H4v16h5M8 12h13m-4-4 4 4-4 4'],
  edit: ['m16 3 5 5-12 12H4v-5zM13 6l5 5'],
  trash: ['M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7'],
  play: ['m9 5 11 7-11 7z'],
  robot: ['M5 7h14v14H5zM12 3v4M9 12h.01M15 12h.01M9 17h6M2 11v6M22 11v6'],
  room: ['M4 21V5l8-3v19M12 6h8v15M2 21h20M8 11v2'],
  info: ['M12 10v7M12 7h.01'],
  lock: ['M6 10h12v11H6zM8 10V7a4 4 0 0 1 8 0v3'],
  eye: ['M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6'],
  link: ['m10 13 4-4M8 15l-1 1a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0M13 9l1-1a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0'],
}
</script>
<template>
  <svg :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path v-for="(d,i) in paths[name] || paths.grid" :key="i" :d="d" /></svg>
</template>
