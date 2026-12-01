<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { api } from '../api.js'
import Icon from './Icon.vue'

const props = defineProps({ tenantId: String, admin: Boolean, embedded: Boolean })
const data = ref(null), period = ref('month'), anchor = ref(''), page = ref(1), loading = ref(false), error = ref(''), notice = ref('')
const creditBusy = ref(false), amount = ref(''), note = ref(''), revokeBusy = ref('')
const pendingCredit = ref(null)
let controller, request = 0, timer, disposed = false
const endpoint = computed(() => props.admin && props.tenantId ? `/admin/customers/${encodeURIComponent(props.tenantId)}/billing` : '/billing')
const canManage = computed(() => props.admin && Boolean(props.tenantId))
const wallet = computed(() => data.value?.wallet || {})
const available = computed(() => wallet.value.available ?? wallet.value.balance ?? '0')
const zeroMoney = value => /^-?0*(?:\.0*)?$/.test(String(value ?? '0'))
const emptyWallet = computed(() => zeroMoney(wallet.value.balance))
const balanceStatus = computed(() => {
  if (!wallet.value.firstTopupAt && zeroMoney(wallet.value.balance)) return '尚未充值'
  if (emptyWallet.value && data.value?.allTime && Number(data.value.allTime.revoked) > 0
    && Number(data.value.allTime.credited) - Number(data.value.allTime.revoked) <= 0) return '充值已全部撤销'
  if (emptyWallet.value) return '余额已用完，付费播放已停止'
  if (zeroMoney(available.value) && !zeroMoney(wallet.value.reserved)) return '当前暂无可用余额'
  return '余额可用'
})
const categoryInfo = [{ category: 'mp3', label: 'MP3 播放', rate: '5.00 豆 / 小时', color: '#7596bd' }, { category: 'tts', label: 'TTS 语音', rate: '20.00 豆 / 小时', color: '#9a91bc' }, { category: 'barrage', label: '弹幕回复', rate: '0.01 豆 / 秒', color: '#7faaa2' }]
const categories = computed(() => categoryInfo.map(info => ({ ...info, ...(data.value?.categories?.find(item => item.category === info.category) || {}) })))
const categoryTotal = computed(() => categories.value.reduce((total, item) => total + Number(item.net || 0), 0))
// A reversal line is accounting detail; the cancelled top-up carries its own
// status in the credit table, so it must not appear as a consumption row.
const expenses = computed(() => (data.value?.ledger || []).filter(item => item.kind === 'usage'))
const credits = computed(() => (data.value?.ledger || []).filter(item => item.kind === 'credit'))
const periods = [{ value: 'day', label: '日' }, { value: 'week', label: '周' }, { value: 'month', label: '月' }]
const periodUnit = computed(() => ({ day: '天', week: '周', month: '月' })[period.value])
const isPastPeriod = computed(() => Boolean(data.value?.period?.end) && new Date(data.value.period.end).getTime() <= Date.now())
const canGoPrevious = computed(() => Boolean(wallet.value.firstTopupAt && data.value?.period?.start) && new Date(data.value.period.start).getTime() > new Date(wallet.value.firstTopupAt).getTime())
const shanghaiDate = value => new Date(value + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
const fmt = value => {
  const raw = String(value ?? '0'), match = raw.match(/^(-?)(\d+)(?:\.(\d+))?$/)
  if (!match) return '0.00'
  const decimals = match[3] || ''
  let cents = BigInt(match[2]) * 100n + BigInt(decimals.slice(0, 2).padEnd(2, '0'))
  if (decimals.length > 2 && decimals[2] >= '5') cents += 1n
  const whole = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${cents === 0n ? '' : match[1]}${whole}.${(cents % 100n).toString().padStart(2, '0')}`
}
const beanValue = value => Number(String(value ?? '0').replace(/,/g, '')) || 0
const usedOf = entry => Math.max(0, beanValue(entry.credit) - beanValue(entry.lotRemaining))
const date = (value, compact = false) => value ? new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', ...(compact ? {} : { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) }).format(new Date(value)) : '尚未充值'
const duration = value => {
  const seconds = Math.max(0, Number(value || 0)) / 1000
  if (seconds < 60) return `${seconds.toFixed(3).replace(/\.?0+$/, '')} 秒`
  const minutes = Math.floor(seconds / 60)
  return minutes < 60 ? `${minutes} 分 ${Math.floor(seconds % 60)} 秒` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
}
const categoryName = key => categoryInfo.find(item => item.category === key)?.label || '服务使用'
const periodRange = computed(() => {
  if (!data.value?.period?.start) return ''
  const start = data.value.period.start
  const end = new Date(new Date(data.value.period.end).getTime() - 1).toISOString()
  return `${date(start, true)} — ${date(end, true)}`
})
const pendingStorageKey = () => `miaofei-billing-credit:${props.tenantId}`
function storePending(value) {
  pendingCredit.value = value
  try { value ? sessionStorage.setItem(pendingStorageKey(), JSON.stringify(value)) : sessionStorage.removeItem(pendingStorageKey()) } catch { /* The in-memory key still protects retries in this view. */ }
}
async function load({ quiet = false } = {}) {
  const current = ++request
  controller?.abort(); controller = new AbortController()
  if (!quiet) loading.value = true
  try {
    const result = await api(`${endpoint.value}?period=${period.value}&page=${page.value}${anchor.value ? `&anchor=${encodeURIComponent(anchor.value)}` : ''}`, { signal: controller.signal })
    if (disposed || current !== request) return
    data.value = result; error.value = ''
  } catch (err) { if (current === request && err.name !== 'AbortError') error.value = err.message }
  finally { if (current === request) loading.value = false }
}
function choosePeriod(value) { if (period.value !== value) { period.value = value; page.value = 1; load() } }
function changePage(value) { page.value = value; load() }
function movePeriod(direction) {
  if (loading.value || !data.value?.period || (direction < 0 ? !canGoPrevious.value : !isPastPeriod.value)) return
  const boundary = new Date(direction < 0 ? data.value.period.start : data.value.period.end).getTime()
  anchor.value = shanghaiDate(direction < 0 ? boundary - 1 : boundary)
  page.value = 1; load()
}
function returnToCurrent() { anchor.value = ''; page.value = 1; load() }
async function credit() {
  if (!canManage.value || creditBusy.value) return
  error.value = ''; notice.value = ''
  if (!pendingCredit.value) {
    const value = amount.value.trim()
    if (!/^\d+(?:\.\d{1,6})?$/.test(value) || Number(value) <= 0 || Number(value) > 100000000) { error.value = '请输入有效充值豆数（0.00–100,000,000.00，不含 0.00）。'; return }
    // The entered amount is exactly what lands in the wallet: no 折 multiplier.
    storePending({ amount: value, note: note.value.trim(), idempotencyKey: crypto.randomUUID() })
  }
  creditBusy.value = true
  try {
    await api(`${endpoint.value}/credits`, { method: 'POST', body: pendingCredit.value })
    if (disposed) return
    storePending(null); amount.value = ''; note.value = ''; notice.value = '充值成功。'; page.value = 1
    await load({ quiet: true })
  } catch (err) {
    if (disposed || err.name === 'AbortError') return
    if (err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429 && err.status !== 409) storePending(null)
    error.value = pendingCredit.value ? `${err.message} 请重试这笔充值。` : err.message
  } finally { creditBusy.value = false }
}
async function revoke(entry) {
  if (!canManage.value || revokeBusy.value) return
  const remaining = beanValue(entry.lotRemaining), used = usedOf(entry)
  const detail = used > 0
    ? `这笔 ${fmt(entry.credit)} 豆中，${fmt(used)} 豆已用于播放，只能退回未使用的 ${fmt(remaining)} 豆。`
    : `将退回 ${fmt(remaining)} 豆。`
  if (!window.confirm(`撤销这笔充值？\n\n${detail}\n撤销后这笔记录会标记为已撤销，不能恢复。`)) return
  revokeBusy.value = entry.id; error.value = ''; notice.value = ''
  try {
    await api(`${endpoint.value}/credits/${encodeURIComponent(entry.id)}/revoke`, { method: 'POST', body: {} })
    if (disposed) return
    notice.value = `已撤销这笔充值，退回 ${fmt(remaining)} 豆。`
    await load({ quiet: true })
  } catch (err) { if (!disposed && err.name !== 'AbortError') error.value = err.message }
  finally { if (!disposed) revokeBusy.value = '' }
}
watch(endpoint, () => {
  data.value = null; anchor.value = ''; page.value = 1; error.value = ''; notice.value = ''; amount.value = ''; note.value = ''; pendingCredit.value = null
  if (canManage.value) {
    try {
      const stored = JSON.parse(sessionStorage.getItem(pendingStorageKey()) || 'null')
      if (stored?.idempotencyKey && stored?.amount) {
        // A retry kept from an older build may still carry a discount field.
        const { discountBps, ...rest } = stored
        pendingCredit.value = rest; amount.value = stored.amount; note.value = stored.note || ''
      }
    } catch { /* Ignore unavailable browser storage. */ }
  }
  load()
}, { immediate: true })
timer = setInterval(() => { if (!document.hidden && !creditBusy.value && !loading.value) load({ quiet: true }) }, 15000)
onBeforeUnmount(() => { disposed = true; request++; controller?.abort(); clearInterval(timer) })
</script>

<template>
<section :class="['billing-view', 'view-enter', { embedded }]" aria-label="喵飞豆">
  <header class="billing-heading"><div><div class="eyebrow">MIAOFEI BEANS</div><component :is="embedded ? 'h2' : 'h1'">喵飞豆</component><p>每一次表达，用量清晰可见。</p></div><button class="button secondary" :disabled="loading || creditBusy" @click="load()">{{ loading ? '更新中…' : '刷新' }}</button></header>
  <p v-if="error" class="form-error" role="alert">{{ error }}</p><p v-if="notice" class="billing-notice" role="status">{{ notice }}</p>
  <p v-if="!data && loading" class="billing-loading" role="status">正在加载…</p>
  <template v-if="data">
    <div class="billing-summary">
      <section class="billing-card balance-card"><div class="balance-caption"><span>当前余额</span><Icon name="beans" :size="19" /></div><div class="balance-number">{{ fmt(wallet.balance) }} <span>豆</span></div><p v-if="Number(wallet.reserved) > 0" class="reserve-line">可用 {{ fmt(available) }} 豆</p><p :class="['balance-status', { empty: emptyWallet }]" role="status"><i></i>{{ balanceStatus }}</p><div class="balance-foot"><span>首次充值</span><strong>{{ date(wallet.firstTopupAt) }}</strong></div></section>
      <section class="billing-card lifetime-card"><h3>自首次充值以来</h3><dl><div><dt>累计充值</dt><dd>{{ fmt(data.allTime?.credited) }} <small>豆</small></dd></div><div><dt>实扣</dt><dd>{{ fmt(data.allTime?.net) }} <small>豆</small></dd></div><div><dt>已撤销</dt><dd>{{ fmt(data.allTime?.revoked) }} <small>豆</small></dd></div></dl><div class="billing-prices"><span v-for="item in categoryInfo" :key="item.category">{{ item.label }}<strong>{{ item.rate }}</strong></span></div></section>
    </div>
    <form v-if="canManage" class="billing-card credit-form" @submit.prevent="credit">
      <div class="credit-heading"><Icon name="beans" :size="19" /><h3>充值</h3></div>
      <div class="credit-fields">
        <label class="field credit-amount"><span>充值豆数</span><div class="credit-input"><input v-model="amount" inputmode="decimal" placeholder="100.00" required :disabled="creditBusy || Boolean(pendingCredit)" /><span>豆</span></div></label>
        <label class="field credit-remark"><span>备注 <small>选填</small></span><input v-model="note" maxlength="500" placeholder="添加备注" :disabled="creditBusy || Boolean(pendingCredit)" /></label>
        <button class="button primary credit-submit" :disabled="creditBusy">{{ creditBusy ? '充值中…' : pendingCredit ? '重试这笔充值' : '确认充值' }}</button>
      </div>
      <p class="credit-hint">填写的豆数即为到账豆数。需要多送，直接填多送后的总数即可。</p>
      <p v-if="pendingCredit && !creditBusy" class="retry-note">充值结果待确认，请重试。</p>
    </form>
    <section class="billing-card usage-card"><div class="billing-section-heading"><div><h3>用量概览</h3><p>{{ periodRange }} · 上海时间</p></div><div class="period-tools"><button v-if="isPastPeriod" class="period-current" :disabled="loading" @click="returnToCurrent">回到本期</button><div class="period-navigation" role="group" aria-label="切换统计时段"><button class="period-arrow previous" :aria-label="`前一${periodUnit}`" :title="`前一${periodUnit}`" :disabled="loading || !canGoPrevious" @click="movePeriod(-1)"><Icon name="chevron" :size="14" /></button><div class="period-switch" role="group" aria-label="统计周期"><button v-for="item in periods" :key="item.value" :class="{ active: period === item.value }" :aria-pressed="period === item.value" :disabled="loading" @click="choosePeriod(item.value)">{{ item.label }}</button></div><button class="period-arrow" :aria-label="`后一${periodUnit}`" :title="`后一${periodUnit}`" :disabled="loading || !isPastPeriod" @click="movePeriod(1)"><Icon name="chevron" :size="14" /></button></div></div></div><div class="period-metrics"><div><span>实扣</span><strong>{{ fmt(data.totals?.net) }} <small>豆</small></strong></div><div><span>消费时长</span><strong>{{ duration(data.totals?.durationMs) }}</strong></div></div><div class="usage-chart" role="img" :aria-label="`三类服务实扣占比，合计 ${fmt(data.totals?.net)} 豆`"><span v-for="item in categories" :key="item.category" :style="{ width: `${categoryTotal ? Number(item.net || 0) / categoryTotal * 100 : 0}%`, background: item.color }"></span></div><div class="category-grid"><article v-for="item in categories" :key="item.category"><h4><i :style="{ background: item.color }"></i>{{ item.label }}</h4><strong>{{ fmt(item.net) }} <small>豆</small></strong><p>{{ duration(item.durationMs) }}</p></article></div><p v-if="!Number(data.totals?.durationMs)" class="billing-empty-note">本期暂无消费。</p></section>
    <section class="billing-card ledger-card"><div class="billing-section-heading"><div><h3>收支明细</h3><p>第 {{ data.page || page }} 页</p></div><span class="ledger-unit">单位：豆</span></div>
      <template v-if="data.ledger?.length"><h4 class="ledger-subtitle">消费记录 <span>本页 {{ expenses.length }} 笔</span></h4><div v-if="expenses.length" class="ledger-scroll" tabindex="0" role="region" aria-label="消费明细，可左右滚动"><table><thead><tr><th>时间 / 服务</th><th>直播间 / 时长</th><th>实扣</th><th>余额</th></tr></thead><tbody><tr v-for="entry in expenses" :key="entry.id"><td><strong>{{ categoryName(entry.category) }}</strong><span>{{ date(entry.createdAt) }}</span></td><td><strong class="ledger-room">{{ entry.roomName || '未命名直播间' }}</strong><span>{{ duration(entry.durationMs) }}</span></td><td class="net-value">−{{ fmt(entry.net) }}</td><td>{{ fmt(entry.balance) }}</td></tr></tbody></table></div><p v-else class="ledger-no-rows">本页没有消费记录。</p>
      <h4 class="ledger-subtitle credit-subtitle">充值记录 <span>本页 {{ credits.length }} 笔</span></h4><div v-if="credits.length" class="ledger-scroll" tabindex="0" role="region" aria-label="充值明细，可左右滚动"><table class="credit-table"><thead><tr><th>充值时间 / 备注</th><th>充值豆数</th><th>本笔剩余</th><th>操作</th></tr></thead><tbody><tr v-for="entry in credits" :key="entry.id" :class="{ 'credit-row-revoked': entry.revokedAt }"><td>{{ date(entry.createdAt) }}<span v-if="entry.note" class="credit-note">{{ entry.note }}</span></td><td class="saved-value">+{{ fmt(entry.credit) }}</td><td><strong>{{ fmt(entry.lotRemaining ?? 0) }}</strong><span v-if="entry.revokedAt">已退回 {{ fmt(entry.revoked) }}</span><span v-else>已用 {{ fmt(usedOf(entry)) }}</span></td><td class="credit-action"><span v-if="entry.revokedAt" class="credit-revoked">已撤销</span><button v-else-if="canManage && entry.revocable" class="button subtle credit-revoke" :disabled="Boolean(revokeBusy)" @click="revoke(entry)">{{ revokeBusy === entry.id ? '撤销中…' : '撤销' }}</button><span v-else-if="!entry.revocable" class="credit-spent">已用完</span><span v-else class="credit-spent">—</span></td></tr></tbody></table></div><p v-else class="ledger-no-rows">本页没有充值记录。</p></template>
      <div v-else class="ledger-empty"><Icon name="beans" :size="28"/><strong>暂无记录</strong></div>
      <footer class="ledger-pagination"><span>时间均为上海时间</span><div><button class="button subtle" :disabled="page <= 1 || loading" @click="changePage(page - 1)">上一页</button><span>{{ data.page || page }}</span><button class="button subtle" :disabled="!data.hasMore || loading" @click="changePage(page + 1)">下一页</button></div></footer>
    </section>
  </template>
</section>
</template>

<style scoped>
.billing-view{min-width:0;color:#1d1d1f}.billing-heading{display:flex;align-items:center;justify-content:space-between;gap:20px;margin-bottom:28px}.billing-heading h1,.billing-heading h2{font-size:34px;letter-spacing:-1px;font-weight:650;margin:9px 0}.billing-heading p{font-size:14px;color:#6e6e73}.billing-heading .eyebrow{letter-spacing:2px;font-size:10px}.billing-card{background:#fff;border:1px solid #e7e7ec;border-radius:20px;padding:25px;min-width:0;box-shadow:0 2px 8px #1d1d1f03}.billing-summary{display:grid;grid-template-columns:minmax(0,.9fr) minmax(0,1.3fr);gap:18px;margin-bottom:22px}.balance-caption{display:flex;justify-content:space-between;align-items:center;color:#65656d;font-size:13px}.balance-caption>svg{color:#6c8db4}.balance-number{font-size:40px;letter-spacing:-1.3px;font-weight:650;font-variant-numeric:tabular-nums;margin:18px 0 14px;overflow-wrap:anywhere}.balance-number>span{font-size:14px;font-weight:400;color:#6e6e73;letter-spacing:0}.balance-status{display:flex;align-items:center;gap:7px;color:#647d71;font-size:12px;line-height:1.6}.balance-status>i{width:5px;height:5px;flex-shrink:0;border-radius:50%;background:currentColor}.balance-status.empty{color:#a17446}.balance-foot{display:flex;justify-content:space-between;gap:12px;border-top:1px solid #eeeef2;padding-top:16px;margin-top:23px;font-size:11px;color:#77777f}.balance-foot strong{font-size:11px;font-weight:450;color:#55555e}.offline-note{font-size:11px;color:#77777f;margin-top:10px;line-height:1.6}.reserve-line{font-size:12px;line-height:1.8;color:#626b78;margin-bottom:10px}.reserve-line span{font-size:11px;color:#77777f}.billing-card h3{font-size:16px;font-weight:600;letter-spacing:-.25px}.lifetime-card dl{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px;margin:27px 0 25px}.lifetime-card dt{font-size:12px;color:#6e6e73}.lifetime-card dd{font-size:24px;letter-spacing:-.5px;margin:10px 0 0;font-weight:550;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}.billing-card small{font-size:11px;font-weight:400;color:#7d7d85;letter-spacing:0}.saved-value{color:#557f70!important}.billing-prices{display:flex;gap:15px;justify-content:space-between;padding-top:19px;border-top:1px solid #eeeef2}.billing-prices>span{font-size:11px;color:#77777f}.billing-prices strong{display:block;font-size:12px;font-weight:500;color:#55555f;margin-top:8px}.first-topup-note{font-size:12px;color:#77777f;margin-top:13px}.credit-form{margin-bottom:22px;padding:22px 25px}.credit-heading{display:flex;align-items:center;gap:8px;color:#3273c4}.credit-heading h3{color:#1d1d1f;font-size:15px}.credit-fields{display:grid;grid-template-columns:minmax(120px,.9fr) minmax(160px,1.4fr) auto;gap:14px;align-items:end;margin-top:18px}.credit-form .field{margin:0;min-width:0}.credit-form .field>span,.credit-form .field>label{display:block;font-size:11px;font-weight:450;color:#73737c;margin-bottom:8px}.credit-form .field small{font-size:10px;color:#a2a2aa;margin-left:3px}.credit-form input,.credit-form select{width:100%;min-width:0;min-height:39px;border:1px solid #e4e6ec;border-radius:9px;background:#fff;color:#34343b;font:inherit;font-size:12px;padding:10px 12px;outline:none;transition:border-color .15s,box-shadow .15s}.credit-form input:focus,.credit-form select:focus{border-color:#82b0eb;box-shadow:0 0 0 3px #1677ed0d}.credit-form input::placeholder{color:#adaeb6}.credit-form input:disabled,.credit-form select:disabled{opacity:.6;background:#f8f9fb}.credit-input{position:relative;min-width:0}.credit-input input{padding-right:32px}.credit-input>span{position:absolute;right:12px;top:50%;transform:translateY(-50%);font-size:11px;color:#85858e;pointer-events:none}.credit-hint{font-size:11px;line-height:1.7;color:#85858e;margin-top:11px}.credit-form .credit-submit{font-size:12px;min-height:39px;padding:10px 18px;border-radius:9px;white-space:nowrap}.credit-form .retry-note{margin-top:12px;color:#a17446;font-size:11px}.credit-action{text-align:right}.credit-revoke{font-size:11px;padding:5px 11px;min-height:29px;color:#9a5b4a}.credit-revoked{font-size:11px;color:#9a5b4a}.credit-spent{font-size:11px;color:#9d9da6}.credit-row-revoked td{color:#9d9da6}.credit-row-revoked .saved-value{color:#9d9da6!important}.billing-notice{font-size:13px;line-height:1.6;background:#eef6f2;color:#4b7562;border-radius:12px;padding:13px 16px;margin-bottom:18px}.billing-loading{padding:35px 0;color:#6e6e73;font-size:13px}.billing-section-heading{display:flex;justify-content:space-between;gap:18px;align-items:center}.billing-section-heading p{font-size:11px;color:#77777f;margin-top:9px;line-height:1.6}.period-tools{display:flex;gap:10px;align-items:center;flex-wrap:wrap;justify-content:flex-end}.period-navigation{display:flex;gap:5px;align-items:center}.period-arrow{display:flex;align-items:center;justify-content:center;background:transparent;color:#6e6e73;width:26px;height:30px;border-radius:7px}.period-arrow:hover:not(:disabled){background:#f0f0f3}.period-arrow.previous svg{transform:rotate(180deg)}.period-current{background:transparent;color:#647d9b;font-size:11px;padding:6px 2px;white-space:nowrap}.period-switch{padding:3px;display:flex;background:#f0f0f3;border-radius:9px;flex-shrink:0}.period-switch button{font-size:12px;background:transparent;color:#6e6e73;padding:7px 12px;border-radius:7px}.period-switch button.active{background:white;color:#24242a;box-shadow:0 1px 4px #00000010}.usage-card{margin-bottom:22px}.period-metrics{display:flex;gap:42px;margin-top:28px;margin-bottom:25px}.period-metrics>div{min-width:0}.period-metrics span{font-size:12px;color:#6e6e73}.period-metrics strong{display:block;font-size:24px;font-weight:550;margin-top:9px;letter-spacing:-.5px;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}.usage-chart{display:flex;width:100%;height:7px;border-radius:8px;overflow:hidden;gap:2px;background:#f0f1f4}.usage-chart>span{height:100%;transition:width .25s}.category-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:22px;margin-top:23px}.category-grid article{min-width:0}.category-grid h4{font-size:12px;font-weight:500;display:flex;align-items:center;gap:7px;margin:0 0 12px}.category-grid h4 i{width:6px;height:6px;border-radius:50%;flex-shrink:0}.category-grid article>strong{font-size:19px;font-weight:550;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}.category-grid p{font-size:11px;color:#77777f;line-height:1.8;margin-top:9px}.category-grid p span{display:block}.billing-empty-note{font-size:12px;color:#77777f;line-height:1.7;border-top:1px solid #eeeef2;padding-top:16px;margin-top:22px}.ledger-card{padding-bottom:15px}.ledger-unit{font-size:11px;color:#77777f;white-space:nowrap}.ledger-subtitle{font-size:12px;font-weight:550;margin:25px 0 12px}.ledger-subtitle span{font-size:11px;font-weight:400;color:#85858d;margin-left:8px}.ledger-scroll{max-width:100%;overflow-x:auto;overscroll-behavior-x:contain;-webkit-overflow-scrolling:touch;outline-offset:3px;border-radius:9px}.ledger-scroll table{border-collapse:collapse;width:100%;min-width:560px;font-size:12px;text-align:right;font-variant-numeric:tabular-nums}.ledger-scroll th{font-size:11px;font-weight:500;color:#6e6e73;white-space:nowrap;padding:11px 12px;background:#f7f7f9}.ledger-scroll td{padding:15px 12px;border-bottom:1px solid #eeeef2;white-space:nowrap;vertical-align:top;line-height:1.7}.ledger-scroll th:first-child,.ledger-scroll td:first-child,.ledger-scroll th:nth-child(2),.ledger-scroll td:nth-child(2){text-align:left}.ledger-scroll td strong{display:block;font-weight:500;font-size:12px}.ledger-scroll td span{display:block;color:#77777f;font-size:11px;margin-top:3px}.ledger-room{max-width:160px;white-space:normal;overflow-wrap:anywhere}.net-value{font-weight:550}.ledger-scroll .credit-table{min-width:520px}.credit-note{max-width:280px;white-space:normal;overflow-wrap:anywhere}.ledger-no-rows{font-size:12px;color:#85858d;padding:12px 0}.credit-subtitle{padding-top:5px}.ledger-empty{min-height:195px;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;gap:13px;color:#9397a0}.ledger-empty strong{font-size:14px;color:#65656d;font-weight:500}.ledger-empty p{font-size:12px;line-height:1.7}.ledger-pagination{display:flex;justify-content:space-between;gap:12px;align-items:center;border-top:1px solid #eeeef2;margin-top:22px;padding-top:13px;font-size:11px;color:#77777f}.ledger-pagination>div{display:flex;align-items:center;gap:10px}.ledger-pagination button{font-size:12px}.embedded .billing-heading h2{font-size:26px}.embedded .billing-heading{margin-bottom:20px}.embedded .billing-summary{grid-template-columns:1fr}.embedded .lifetime-card dl{margin-top:20px}
@media(max-width:1050px){.billing-summary{grid-template-columns:1fr}.credit-fields{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}.balance-number{font-size:38px}.balance-foot{max-width:440px}.category-grid{gap:14px}}
@media(max-width:640px){.billing-heading{margin-bottom:22px}.billing-heading h1{font-size:30px}.billing-heading p{font-size:12px}.billing-heading .button{font-size:12px;padding:9px 15px;min-height:37px}.billing-card{padding:20px 17px;border-radius:17px}.billing-summary{gap:13px;margin-bottom:16px}.credit-form{margin-bottom:16px}.billing-heading{gap:12px}.balance-number{font-size:34px}.lifetime-card dd{font-size:21px}.lifetime-card dl{gap:10px}.billing-prices{gap:8px}.billing-prices>span{font-size:10px}.billing-prices strong{font-size:11px}.billing-section-heading{align-items:flex-start;flex-wrap:wrap;gap:14px}.period-switch button{padding:6px 12px}.period-metrics{gap:22px;margin:24px 0}.period-metrics strong{font-size:21px}.category-grid{grid-template-columns:1fr;gap:0;margin-top:14px}.category-grid article{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 14px;padding:13px 0;border-bottom:1px solid #f0f0f3}.category-grid article:last-child{border-bottom:0}.category-grid h4{margin:0}.category-grid article>strong{font-size:17px;text-align:right}.category-grid p{margin:0;grid-column:1/-1;display:flex;justify-content:space-between;gap:10px}.category-grid p span{display:inline;text-align:right}.usage-card{margin-bottom:16px}.credit-fields{grid-template-columns:1fr;gap:12px}.ledger-pagination{gap:5px;flex-wrap:wrap}.ledger-pagination>div{gap:5px}.ledger-pagination>span{font-size:10px}.ledger-pagination button{padding:7px 8px}.balance-foot{flex-wrap:wrap}.billing-empty-note{margin-top:14px}}
@media(prefers-reduced-motion:reduce){.usage-chart>span{transition:none}}
</style>
