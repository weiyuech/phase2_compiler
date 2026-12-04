<script setup>
import { computed, ref, watch, nextTick, onBeforeUnmount } from 'vue'

const props = defineProps({ offer: Object, report: Object, busy: Boolean, error: String, roomName: String, startedAt: String })
const emit = defineEmits(['generate', 'discard', 'saved'])
const dialog = ref(null)
const picture = ref('')
const preparing = ref(false)
const sharing = ref(false)
const preview = ref(false)
const saveError = ref('')
const confirmDiscard = ref(false)
let version = 0, png, filename
const count = n => Math.max(0, Math.floor(Number(n) || 0))
const format = n => n.toLocaleString('zh-CN')
const reportView = computed(() => {
  const r = props.report
  if (!r) return null
  const total = count(r.total), related = count(r.related), unrelated = count(r.unrelated)
  const hasKnowledge = r.hasKnowledge === true
  const pct = n => hasKnowledge && total ? (n * 100 / total).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + '%' : '—'
  const questions = (r.suggestions || []).filter(s => typeof s === 'string' && s.trim())
  const date = new Date(props.startedAt || Date.now())
  return { total, related, unrelated, hasKnowledge, roomName:props.roomName || '直播间',
    sessionTime:date.toLocaleString('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}),
    fraction: hasKnowledge && total ? related / total : 0,
    relatedPct: pct(related), unrelatedPct: pct(unrelated), questions,
    coverage: r.truncated ? (r.totalSeen != null ? '本场共收到 ' + format(count(r.totalSeen)) + ' 条弹幕，纳入统计 ' + format(total) + ' 条。' : '仅纳入部分弹幕，共 ' + format(total) + ' 条。') : '',
    empty: total ? '本场没有可推荐的问题。' : '本场没有收到弹幕。' }
})
const palette = { ink: '#173336', muted: '#4f6566', teal: '#16796f', pale: '#e9f5f1', amber: '#c5823b', rule: '#dbe7e2', bg: '#f4f8f6' }
const font = '"PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif'
const setFont = (ctx, size, weight = 400) => { ctx.font = weight + ' ' + size + 'px ' + font }
function linesFor(ctx, text, width) {
  const lines = []; let line = '', used = 0
  for (const char of text.replace(/\s+/gu, ' ').trim()) {
    const w = ctx.measureText(char).width
    if (line && used + w > width) { lines.push(line); line = ''; used = 0 }
    line += char; used += w
  }
  if (line) lines.push(line)
  return lines
}
// Export the whole report from its data, independently of scroll or viewport size.
function paint(v) {
  const w = 720, canvas = document.createElement('canvas'), ctx = canvas.getContext('2d')
  if (!ctx) throw new Error()
  setFont(ctx, 23)
  const rows = v.questions.map(q => linesFor(ctx, q, 526))
  const notes = [v.coverage, !v.hasKnowledge ? '未设置回答资料，本场弹幕未进行相关性分类。' : ''].filter(Boolean)
  setFont(ctx, 19)
  const noteLines = notes.flatMap(n => linesFor(ctx, n, 598))
  const listTop = 454 + noteLines.length * 30
  const rowsH = rows.reduce((sum, row) => sum + 36 * row.length + 27, 0)
  const listEnd = listTop + 98 + (rows.length ? rowsH : 58)
  const height = listEnd + 84
  // Keep even a long list within mobile browsers' canvas size limits.
  const scale = Math.min(1.5, 4096 / height, Math.sqrt(8000000 / (height * w)))
  canvas.width = Math.ceil(w * scale); canvas.height = Math.ceil(height * scale); ctx.scale(scale, scale)
  const rect = (x,y,width,h,r,color) => {
    ctx.beginPath(); ctx.moveTo(x+r,y); ctx.arcTo(x+width,y,x+width,y+h,r); ctx.arcTo(x+width,y+h,x,y+h,r)
    ctx.arcTo(x,y+h,x,y,r); ctx.arcTo(x,y,x+width,y,r); ctx.closePath(); ctx.fillStyle=color; ctx.fill()
  }
  const text = (s,x,y,size,color=palette.ink,weight=400,maxWidth) => {
    setFont(ctx,size,weight); ctx.fillStyle=color
    if (maxWidth) ctx.fillText(s,x,y,maxWidth)
    else ctx.fillText(s,x,y)
  }
  const rule = (x,y,end) => { ctx.fillStyle=palette.rule; ctx.fillRect(x,y,end-x,1) }
  ctx.fillStyle=palette.bg; ctx.fillRect(0,0,w,height)
  ctx.fillStyle=palette.ink; ctx.fillRect(0,0,w,162)
  ctx.fillStyle='#78d8bb'; ctx.fillRect(39,32,5,24)
  text(v.roomName+' · '+v.sessionTime,57,51,19,'#b8e7d9',600,615)
  text('本场弹幕回顾',39,122,51,'#ffffff',700)
  rect(32,188,656,listTop-210,21,'#ffffff')
  text('弹幕与回答资料的相关性',60,231,25,palette.ink,650)
  const cx=155, cy=331, rad=68
  const arc = (from,to,color) => { ctx.beginPath(); ctx.strokeStyle=color; ctx.lineWidth=19; ctx.arc(cx,cy,rad,from,to); ctx.stroke() }
  arc(0,Math.PI*2,v.hasKnowledge && v.total ? palette.amber : palette.rule)
  if (v.fraction > 0) arc(-Math.PI/2,(v.fraction*2-.5)*Math.PI,palette.teal)
  ctx.textAlign='center'
  text(format(v.total),cx,cy+7,36,palette.ink,700,106); text('统计条数',cx,cy+31,16,palette.muted)
  ctx.textAlign='left'
  const metric=(label,n,p,y,color)=>{
    rect(280,y-14,12,12,4,color); text(label,306,y,22)
    ctx.textAlign='right'; text(v.hasKnowledge ? format(n)+' 条' : '未分类',546,y,22,palette.ink,650,110); text(p,650,y,20,palette.muted,500,78); ctx.textAlign='left'
  }
  metric('相关',v.related,v.relatedPct,310,palette.teal); rule(280,333,650); metric('不相关',v.unrelated,v.unrelatedPct,377,palette.amber)
  noteLines.forEach((s,i)=>text(s,60,435+i*30,19,palette.muted))
  rect(32,listTop,656,listEnd-listTop,21,'#ffffff')
  text('可补充到资料的问题',60,listTop+47,27,palette.ink,700)
  text('从不相关弹幕中，按与资料的接近程度排列',60,listTop+78,17,palette.muted)
  let y=listTop+99
  if (!rows.length) text(v.empty,60,y+29,22,palette.muted)
  rows.forEach((row,i)=>{
    rule(60,y,660)
    const number=String(i+1).padStart(2,'0'); rect(60,y+15,46,34,9,palette.pale)
    text(number,70,y+39,19,palette.teal,650)
    row.forEach((s,j)=>text(s,126,y+40+j*36,23))
    y+=row.length*36+27
  })
  text('喵飞直播',39,height-33,18,palette.teal,650)
  ctx.textAlign='right'; text('弹幕回顾 · 本场统计',680,height-33,17,palette.muted)
  return new Promise((resolve,reject)=>canvas.toBlob(blob=>{
    canvas.width=canvas.height=1
    if (blob) resolve(blob); else reject(new Error())
  },'image/png'))
}
function resetImage() {
  if (picture.value) URL.revokeObjectURL(picture.value)
  picture.value=''; png=null; preview.value=false; saveError.value=''
}
async function prepare() {
  const ticket=++version
  resetImage(); sharing.value=false; preparing.value=false
  const v=reportView.value
  if (!v || !props.offer) return
  preparing.value=true
  try {
    const image=await paint(v)
    if (ticket!==version) return
    png=image
    const now=new Date()
    const name=v.roomName.replace(/[^\p{L}\p{N} _-]+/gu,'').slice(0,50) || '直播间'
    filename=name+'-弹幕回顾-'+[now.getFullYear(),String(now.getMonth()+1).padStart(2,'0'),String(now.getDate()).padStart(2,'0'),String(now.getHours()).padStart(2,'0'),String(now.getMinutes()).padStart(2,'0')].join('')+'.png'
    picture.value=URL.createObjectURL(image)
  } catch { if (ticket===version) saveError.value='图片生成失败。可以重试，回顾仍在此处。' }
  finally { if (ticket===version) preparing.value=false }
}
watch([reportView,()=>props.offer?.sessionId],()=>{confirmDiscard.value=false; prepare()}, {immediate:true})
watch(()=>!!props.offer,async active=>{
  await nextTick()
  if (active && dialog.value && !dialog.value.open) dialog.value.showModal()
}, {immediate:true})
onBeforeUnmount(()=>{ ++version; resetImage() })
async function save() {
  if (!picture.value || !png || sharing.value) return
  const ticket=version
  sharing.value=true; saveError.value=''
  try {
    // The prebuilt Blob lets share() run within the original button gesture on iOS.
    if (typeof File==='function' && navigator.share && navigator.canShare) {
      const file=new File([png],filename,{type:'image/png'}), data={files:[file]}
      if (navigator.canShare(data)) {
        try { await navigator.share(data); if (ticket===version) emit('saved'); return }
        catch (err) { if (err?.name==='AbortError' || ticket!==version) return }
      }
    }
    const a=document.createElement('a')
    if (!('download' in a)) { preview.value=true; return }
    // A separate URL survives parent cleanup while the browser starts the download.
    const url=URL.createObjectURL(png)
    try {
      a.href=url; a.download=filename; document.body.appendChild(a); a.click()
    } finally { a.remove(); setTimeout(()=>URL.revokeObjectURL(url),30000) }
    if (ticket===version) emit('saved')
  } catch { if(ticket===version) { saveError.value='未能保存，可打开图片后长按或右键保存。'; preview.value=true } }
  finally { if(ticket===version) sharing.value=false }
}
function closeRequested() {
  if (sharing.value || props.busy) return
  if (preview.value) { preview.value=false; return }
  confirmDiscard.value=!confirmDiscard.value
}
</script>

<template>
  <Teleport to="body">
    <dialog v-if="offer" ref="dialog" class="recap-dialog" aria-labelledby="recap-title" @cancel.prevent="closeRequested">
      <div class="recap-top">
        <span class="recap-kicker"><i aria-hidden="true"></i>直播回顾</span>
        <h2 id="recap-title">{{ reportView ? '本场弹幕回顾' : '生成本场弹幕回顾？' }}</h2>
        <p>{{ reportView ? '看看观众聊了什么，把值得跟进的问题留给下一场。' : '弹幕回复已关闭。现在可以查看弹幕与回答资料的相关性，以及值得跟进的问题。' }}</p>
      </div>
      <div class="recap-content">
        <template v-if="reportView">
          <h3>弹幕与回答资料的相关性</h3>
          <div class="recap-summary">
            <div class="recap-ring" :class="{neutral: !reportView.hasKnowledge || !reportView.total}" :style="{'--part': (reportView.fraction*100)+'%'}">
              <div><strong>{{ format(reportView.total) }}</strong><span>统计条数</span></div>
            </div>
            <dl class="recap-legend">
              <div><dt><i></i>相关</dt><dd><b>{{ reportView.hasKnowledge ? format(reportView.related)+' 条' : '未分类' }}</b><small>{{ reportView.relatedPct }}</small></dd></div>
              <div><dt><i></i>不相关</dt><dd><b>{{ reportView.hasKnowledge ? format(reportView.unrelated)+' 条' : '未分类' }}</b><small>{{ reportView.unrelatedPct }}</small></dd></div>
            </dl>
          </div>
          <p v-if="reportView.coverage" class="recap-note">{{ reportView.coverage }}</p>
          <p v-if="!reportView.hasKnowledge" class="recap-note">未设置回答资料，本场弹幕未进行相关性分类。</p>
          <div class="recap-questions">
            <h3>可补充到资料的问题</h3><p class="recap-caption">从不相关弹幕中，按与资料的接近程度排列</p>
            <ol v-if="reportView.questions.length"><li v-for="(q,i) in reportView.questions" :key="i"><span aria-hidden="true">{{ String(i+1).padStart(2,'0') }}</span>{{ q }}</li></ol>
            <p v-else class="recap-note">{{ reportView.empty }}</p>
          </div>
          <div v-if="picture" class="recap-extra"><button type="button" :aria-expanded="preview" @click="preview=!preview">{{ preview?'收起图片':'预览完整图片' }}</button>
            <template v-if="preview"><p>在手机上长按图片，或在电脑上右键保存。</p><img :src="picture" alt="完整弹幕回顾长图，包含上方的统计和全部建议问题"></template>
          </div>
        </template>
        <p v-if="error || saveError" class="recap-error" role="alert">{{ error || saveError }}</p>
        <p class="recap-caption">回顾仅供本次查看，离开前可将图片保存在自己的设备上。</p>
        <div v-if="confirmDiscard" class="recap-confirm">
          <p>放弃后将无法再查看本场回顾。</p>
          <button type="button" @click="confirmDiscard=false">返回</button>
          <button type="button" class="recap-main" @click="emit('discard')">确认放弃</button>
        </div>
        <div v-else class="recap-actions">
          <button v-if="!reportView" type="button" class="recap-main" :disabled="busy" @click="emit('generate')">{{ busy ? '正在整理弹幕…' : error ? '重新生成' : '生成回顾' }}</button>
          <button v-else-if="!picture && !preparing" type="button" class="recap-main" @click="prepare">重新生成图片</button>
          <button v-else type="button" class="recap-main" :disabled="!picture || sharing || busy" @click="save">{{ preparing?'正在准备图片…':sharing?'正在保存…':'保存回顾图片' }}</button>
          <button type="button" :disabled="busy || sharing" @click="confirmDiscard=true">{{ reportView ? '放弃回顾' : '不生成' }}</button>
        </div>
      </div>
    </dialog>
  </Teleport>
</template>

<style scoped>
.recap-dialog{width:min(540px,calc(100vw - 28px));max-width:100%;max-height:calc(100vh - 32px);max-height:calc(100dvh - 32px);overflow:auto;overscroll-behavior:contain;margin:auto;padding:0;border:0;border-radius:22px;background:#fff;color:#173336;box-shadow:0 24px 80px #15272338}
.recap-dialog::backdrop{background:#15272375}
.recap-dialog *{box-sizing:border-box}
.recap-top{padding:26px 28px 25px;background:#173336;color:#fff}
.recap-kicker{display:flex;gap:9px;align-items:center;font-size:12px;letter-spacing:.13em;color:#b8e7d9;font-weight:650}
.recap-kicker i{width:4px;height:15px;background:#78d8bb;border-radius:2px}
.recap-top h2{margin:12px 0 8px;font-size:clamp(24px,5vw,31px);line-height:1.25;letter-spacing:-.04em;color:#fff}
.recap-top p{margin:0;font-size:14px;line-height:1.65;color:#d6e7e0}
.recap-content{padding:22px 28px 24px}
.recap-dialog h3{margin:0;font-size:17px;letter-spacing:-.01em;color:#173336}
.recap-summary{display:flex;align-items:center;gap:clamp(15px,4vw,32px);margin:17px 0}
.recap-ring{width:119px;aspect-ratio:1;flex:none;border-radius:50%;display:grid;place-items:center;background:conic-gradient(#16796f 0 var(--part),#c5823b var(--part) 100%)}
.recap-ring.neutral{background:#dbe7e2}
.recap-ring>div{display:grid;align-content:center;gap:2px;width:80%;height:80%;border-radius:50%;background:#fff;text-align:center}
.recap-ring strong{font-size:clamp(17px,5vw,25px);font-variant-numeric:tabular-nums;line-height:1.1;overflow-wrap:anywhere}
.recap-ring span,.recap-caption,.recap-legend small,.recap-extra p{font-size:12px;color:#4f6566;line-height:1.65}
.recap-legend{flex:1;min-width:0;margin:0}
.recap-legend>div,.recap-legend dt,.recap-legend dd{display:flex;align-items:center;gap:7px}
.recap-legend>div{justify-content:space-between;padding:9px 0;border-bottom:1px solid #e0e9e4}
.recap-legend dt,.recap-legend dd{margin:0;font-size:14px}
.recap-legend dt i{width:10px;height:10px;border-radius:3px;background:#16796f}
.recap-legend>div+div i{background:#c5823b}
.recap-legend dd{flex-wrap:wrap;justify-content:flex-end;font-variant-numeric:tabular-nums}
.recap-legend small{min-width:36px;text-align:right}
.recap-note,.recap-error{font-size:13px;line-height:1.65;margin:8px 0 0;padding:10px 13px;border-radius:8px;background:#f2f6f4;color:#415b58}
.recap-error{color:#8b3028;background:#fff2ef}
.recap-questions{margin:23px 0 12px;padding-top:18px;border-top:1px solid #dbe7e2}
.recap-caption,.recap-extra p{margin:5px 0 0}
.recap-questions ol{list-style:none;margin:10px 0;padding:0}
.recap-questions li{display:flex;align-items:baseline;gap:11px;padding:10px 0;border-bottom:1px solid #e7eeea;font-size:15px;line-height:1.6;overflow-wrap:anywhere;white-space:pre-line}
.recap-questions li span{font-weight:650;font-size:12px;color:#11665e;background:#e9f5f1;padding:1px 7px;border-radius:5px;font-variant-numeric:tabular-nums}
.recap-extra{margin-bottom:14px}
.recap-extra img{width:100%;height:auto;display:block;margin-top:10px;border-radius:10px}
.recap-dialog button{font:inherit;font-size:14px;font-weight:600;cursor:pointer;background:#edf3f0;color:#34544e;border:0;min-height:44px;padding:9px 16px;border-radius:11px}
.recap-dialog button:focus-visible{outline:3px solid #26948b;outline-offset:3px}
.recap-dialog button:disabled{cursor:wait;opacity:.6}
.recap-dialog .recap-main{background:#116d62;color:white}
.recap-actions,.recap-confirm{margin-top:16px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.recap-confirm p{width:100%;font-size:14px;margin:0 0 3px}
.recap-extra button{background:transparent;color:#116d62;padding:4px 0;text-decoration:underline;text-underline-offset:3px}
@media(max-width:420px){.recap-content,.recap-top{padding-left:18px;padding-right:18px}.recap-ring{width:90px}.recap-summary{gap:12px}.recap-legend dd{gap:3px}.recap-legend dt,.recap-legend dd{font-size:13px}.recap-actions>button{flex:auto}}
</style>
