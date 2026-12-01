import { randomUUID } from 'node:crypto'
import { requirePlatformAdmin } from './admin.js'
import { fail, id, object, text } from './validation.js'

export const BEAN_UNITS = 36_000_000_000n
export const BILLING_RATES = Object.freeze({ mp3: 50_000n, tts: 200_000n, barrage: 360_000n })
const categories = Object.keys(BILLING_RATES)
const PAGE_SIZE = 25
const DAY_MS = 86_400_000
const SHANGHAI_OFFSET = 8 * 60 * 60 * 1000

// Decimal presentation is rounded to nine places; units remain authoritative.
export function formatBeans(value) {
  const units = BigInt(value), negative = units < 0n, absolute = negative ? -units : units
  const scaled = (absolute * 1_000_000_000n + BEAN_UNITS / 2n) / BEAN_UNITS
  const fraction = String(scaled % 1_000_000_000n).padStart(9, '0').replace(/0+$/, '')
  return `${negative && scaled ? '-' : ''}${scaled / 1_000_000_000n}${fraction ? `.${fraction}` : ''}`
}

export function parseCredit(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,8})(?:\.\d{1,6})?$/.test(value)) fail(400, '充值数量须为正数，最多六位小数')
  const [whole, fraction = ''] = value.split('.')
  const units = BigInt(whole) * BEAN_UNITS + BigInt(fraction.padEnd(6, '0')) * (BEAN_UNITS / 1_000_000n)
  if (units <= 0n || units > 100_000_000n * BEAN_UNITS) fail(400, '单次充值数量须大于 0 且不超过 100000000 喵飞豆')
  return units
}

export function billingPeriod(kind = 'month', now = new Date(), anchor) {
  if (!['day', 'week', 'month'].includes(kind)) fail(400, '账单周期无效')
  const today = new Date(new Date(now).getTime() + SHANGHAI_OFFSET).toISOString().slice(0, 10)
  if (anchor !== undefined) {
    if (typeof anchor !== 'string' || !/^(?:20\d{2}|2100)-\d{2}-\d{2}$/.test(anchor)) fail(400, '账单日期须为 2000 至 2100 年的 YYYY-MM-DD 日期')
    const parsed = new Date(`${anchor}T00:00:00.000Z`)
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== anchor) fail(400, '账单日期无效')
    if (anchor > today) fail(400, '账单日期不能晚于今天')
  }
  anchor ??= today
  const local = new Date(`${anchor}T00:00:00.000Z`)
  let start = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()), end
  if (kind === 'week') start -= ((local.getUTCDay() + 6) % 7) * DAY_MS
  if (kind === 'month') {
    start = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1)
    end = Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 1)
  } else end = start + (kind === 'week' ? 7 : 1) * DAY_MS
  return { kind, anchor, timeZone: 'Asia/Shanghai', start: new Date(start - SHANGHAI_OFFSET).toISOString(), end: new Date(end - SHANGHAI_OFFSET).toISOString() }
}

function insufficient() {
  throw Object.assign(new Error('喵飞豆余额不足，请联系管理员充值'), { statusCode: 402, code: 'BILLING_INSUFFICIENT' })
}
function streamName(value) { return text(value, '播放标识', 128, { trim: false }) }
function milliseconds(value, name, { zero = true } = {}) {
  if (!Number.isSafeInteger(value) || value < (zero ? 0 : 1) || value > DAY_MS) fail(400, `${name}无效`)
  return value
}
async function lockTenant(tx, tenantId, { shared = false } = {}) {
  const rows = (await tx.query(`SELECT id FROM tenants WHERE id=$1 FOR ${shared ? 'SHARE' : 'UPDATE'}`, [tenantId])).rows
  if (!rows.length) fail(404, '未找到此账号')
}
async function walletRow(tx, tenantId) {
  return (await tx.query('SELECT * FROM billing_wallets WHERE tenant_id=$1', [tenantId])).rows[0]
}
async function isInternalTenant(tx, tenantId) {
  // Match the administrator workspace's account classification. Exemption
  // belongs to the account being played, never to the requesting actor.
  return (await tx.query(`SELECT 1 FROM users u JOIN platform_admins a ON a.user_id=u.id
    WHERE u.tenant_id=$1 LIMIT 1`, [tenantId])).rows.length > 0
}
async function reservedUnits(tx, tenantId) {
  return BigInt((await tx.query('SELECT coalesce(sum(reserved_units),0) AS total FROM billing_streams WHERE tenant_id=$1 AND NOT terminal', [tenantId])).rows[0].total)
}
async function walletView(tx, tenantId, row) {
  const balance = BigInt(row?.balance_units ?? 0), reserved = await reservedUnits(tx, tenantId)
  return { balance: formatBeans(balance), balanceUnits: String(balance), reserved: formatBeans(reserved),
    reservedUnits: String(reserved), available: formatBeans(balance - reserved), availableUnits: String(balance - reserved),
    firstTopupAt: row?.first_topup_at ?? null }
}
async function openWallet(tx, tenantId) {
  await lockTenant(tx, tenantId)
  await tx.query('INSERT INTO billing_wallets(tenant_id) VALUES($1) ON CONFLICT DO NOTHING', [tenantId])
  // Abandoned output gets no speculative debit. Closing the allocation also
  // rejects late/replayed receipts, so released funds cannot be spent twice.
  const expired = (await tx.query(`SELECT stream_id FROM billing_streams
    WHERE tenant_id=$1 AND NOT terminal AND updated_at + ((duration_ms+300000) * interval '1 millisecond') < now()`, [tenantId])).rows
  for (const row of expired) {
    await releaseAllocations(tx, tenantId, row.stream_id)
    await tx.query(`UPDATE billing_streams SET terminal=true,reserved_units=0,reason='receipt_timeout',updated_at=now()
      WHERE tenant_id=$1 AND stream_id=$2`, [tenantId, row.stream_id])
  }
  return walletRow(tx, tenantId)
}
async function releaseAllocations(tx, tenantId, streamId) {
  const allocations = (await tx.query(`SELECT * FROM billing_stream_allocations
    WHERE tenant_id=$1 AND stream_id=$2 AND reserved_units>0 ORDER BY sequence`, [tenantId, streamId])).rows
  for (const allocation of allocations) {
    await tx.query('UPDATE billing_credit_lots SET reserved_units=reserved_units-$3 WHERE tenant_id=$1 AND id=$2',
      [tenantId, allocation.lot_id, allocation.reserved_units])
  }
  await tx.query('UPDATE billing_stream_allocations SET reserved_units=0 WHERE tenant_id=$1 AND stream_id=$2', [tenantId, streamId])
}
async function consumeAllocation(tx, tenantId, streamId, allocation, units) {
  if (units <= 0n) return
  await tx.query(`UPDATE billing_credit_lots SET remaining_units=remaining_units-$3,reserved_units=reserved_units-$3
    WHERE tenant_id=$1 AND id=$2`, [tenantId, allocation.lot_id, String(units)])
  await tx.query(`UPDATE billing_stream_allocations SET consumed_units=consumed_units+$4,reserved_units=reserved_units-$4
    WHERE tenant_id=$1 AND stream_id=$2 AND sequence=$3`, [tenantId, streamId, allocation.sequence, String(units)])
}
function streamView(row, wallet) {
  const remaining = Number(row.allowed_duration_ms) - Number(row.played_ms)
  return { streamId: row.stream_id, category: row.category, durationMs: Number(row.duration_ms),
    allowedDurationMs: Number(row.allowed_duration_ms), maxPlayableMs: Number(row.allowed_duration_ms),
    playedMs: Number(row.played_ms), remainingAffordableMs: row.terminal ? 0 : remaining,
    terminal: row.terminal, reason: row.reason,
    exhausted: remaining <= 0 && Number(row.allowed_duration_ms) < Number(row.duration_ms),
    funded: Boolean(wallet?.first_topup_at), balance: formatBeans(wallet?.balance_units ?? 0),
    balanceUnits: String(wallet?.balance_units ?? 0) }
}
function ledgerView(row) {
  return { id: row.id, kind: row.kind, category: row.category, roomId: row.room_snapshot_id, roomName: row.room_name,
    streamId: row.stream_id, durationMs: Number(row.duration_ms), gross: formatBeans(row.gross_units),
    grossUnits: String(row.gross_units), saved: formatBeans(row.saved_units),
    savedUnits: String(row.saved_units), net: formatBeans(row.net_units), netUnits: String(row.net_units),
    credit: formatBeans(row.credit_units), balance: formatBeans(row.balance_units),
    note: row.note, createdAt: row.created_at,
    ...(row.kind === 'credit' ? { lotRemaining: formatBeans(row.lot_remaining_units ?? 0),
      lotRemainingUnits: String(row.lot_remaining_units ?? 0), lotReserved: formatBeans(row.lot_reserved_units ?? 0),
      lotReservedUnits: String(row.lot_reserved_units ?? 0), revokedAt: row.lot_revoked_at ?? null,
      revoked: formatBeans(row.lot_revoked_units ?? 0), revokedUnits: String(row.lot_revoked_units ?? 0),
      // Only an untouched or partly used credit can be cancelled; one whose
      // beans were already spent has nothing left to give back.
      revocable: !row.lot_revoked_at && BigInt(row.lot_remaining_units ?? 0) > 0n } : {}),
    ...(row.kind === 'revoke' ? { revoked: formatBeans(row.revoked_units), revokedUnits: String(row.revoked_units),
      revokedCreditId: row.revoked_credit_id } : {}) }
}
// Maps a lot row onto the aliases the ledger view reads for a credit entry.
function lotView(lot) {
  return { lot_remaining_units: lot.remaining_units, lot_reserved_units: lot.reserved_units,
    lot_revoked_at: lot.revoked_at, lot_revoked_units: lot.revoked_units }
}
const aggregateColumns = `coalesce(sum(gross_units),0) AS gross, coalesce(sum(saved_units),0) AS saved,
  coalesce(sum(net_units),0) AS net, coalesce(sum(credit_units),0) AS credited,
  coalesce(sum(revoked_units),0) AS revoked, coalesce(sum(duration_ms),0) AS duration_ms`
function aggregateView(row = {}) {
  return { gross: formatBeans(row.gross ?? 0), saved: formatBeans(row.saved ?? 0), net: formatBeans(row.net ?? 0),
    credited: formatBeans(row.credited ?? 0), revoked: formatBeans(row.revoked ?? 0), durationMs: Number(row.duration_ms ?? 0),
    grossUnits: String(row.gross ?? 0), savedUnits: String(row.saved ?? 0), netUnits: String(row.net ?? 0),
    creditedUnits: String(row.credited ?? 0), revokedUnits: String(row.revoked ?? 0) }
}

export function createBillingService({ database, audit } = {}) {
  return {
    async assertCanPlay({ tenantId }) {
      id(tenantId)
      return database.withTenant(tenantId, async tx => {
        if (await isInternalTenant(tx, tenantId)) {
          const wallet = await walletRow(tx, tenantId)
          return { wallet: await walletView(tx, tenantId, wallet), funded: Boolean(wallet?.first_topup_at), billingExempt: true }
        }
        const wallet = await openWallet(tx, tenantId)
        const available = BigInt(wallet.balance_units) - await reservedUnits(tx, tenantId)
        if (!wallet.first_topup_at || available <= 0n) insufficient()
        return { wallet: await walletView(tx, tenantId, wallet), funded: true }
      })
    },

    async begin({ tenantId, roomId, streamId, category, durationMs, deviceId = '', transport = '' }) {
      id(tenantId); id(roomId); streamName(streamId); milliseconds(durationMs, '音频时长', { zero: false })
      if (!categories.includes(category)) fail(400, '计费类型无效')
      deviceId = text(deviceId ?? '', '设备标识', 160, { empty: true })
      transport = text(transport ?? '', '播放通道', 40, { empty: true })
      return database.withTenant(tenantId, async tx => {
        if (await isInternalTenant(tx, tenantId)) {
          const room = (await tx.query('SELECT id FROM rooms WHERE tenant_id=$1 AND id=$2', [tenantId, roomId])).rows[0]
          if (!room) fail(404, '未找到此直播间')
          // Internal playback is stateless accounting-wise. The authenticated
          // coordinator owns stream lifecycle and receipt validation; no fake
          // credits, reservations or zero-priced usage history are required.
          return { ...streamView({ stream_id: streamId, category, duration_ms: durationMs,
            allowed_duration_ms: durationMs, played_ms: 0, discount_bps: 10000,
            terminal: false, reason: '' }, await walletRow(tx, tenantId)), billingExempt: true }
        }
        const wallet = await openWallet(tx, tenantId)
        const existing = (await tx.query('SELECT * FROM billing_streams WHERE tenant_id=$1 AND stream_id=$2', [tenantId, streamId])).rows[0]
        if (existing) {
          if (existing.room_snapshot_id !== roomId || existing.category !== category || Number(existing.duration_ms) !== durationMs
            || existing.device_id !== deviceId || existing.transport !== transport) fail(409, '播放标识已用于不同的计费请求')
          return streamView(existing, wallet)
        }
        const room = (await tx.query('SELECT name FROM rooms WHERE tenant_id=$1 AND id=$2', [tenantId, roomId])).rows[0]
        if (!room) fail(404, '未找到此直播间')
        if (!wallet.first_topup_at) insufficient()
        const lots = (await tx.query(`SELECT * FROM billing_credit_lots WHERE tenant_id=$1
          AND remaining_units>reserved_units ORDER BY created_at,id`, [tenantId])).rows
        let allowed = 0n, reserved = 0n
        const allocations = []
        for (const lot of lots) {
          const netRate = BILLING_RATES[category] * BigInt(lot.discount_bps) / 10000n
          const available = BigInt(lot.remaining_units) - BigInt(lot.reserved_units)
          const remaining = BigInt(durationMs) - allowed
          const duration = available / netRate < remaining ? available / netRate : remaining
          // A sub-millisecond remainder remains the customer's money. Never
          // round it into a debit, or silently move it to a newer lot.
          if (duration === 0n) continue
          allocations.push({ lot, start: allowed, end: allowed + duration, units: duration * netRate })
          allowed += duration
          reserved += duration * netRate
          if (allowed === BigInt(durationMs)) break
        }
        if (allowed <= 0n) insufficient()
        const discounts = [...new Set(allocations.map(a => a.lot.discount_bps))]
        const row = (await tx.query(`INSERT INTO billing_streams
          (tenant_id,stream_id,room_id,room_snapshot_id,room_name,category,duration_ms,allowed_duration_ms,
           rate_units_per_ms,discount_bps,reserved_units,device_id,transport,billing_model)
          VALUES($1,$2,$3,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'lots') RETURNING *`,
        [tenantId, streamId, roomId, room.name, category, durationMs, String(allowed), String(BILLING_RATES[category]),
          discounts.length === 1 ? discounts[0] : null, String(reserved), deviceId, transport])).rows[0]
        for (const [sequence, allocation] of allocations.entries()) {
          await tx.query(`INSERT INTO billing_stream_allocations
            (tenant_id,stream_id,sequence,lot_id,start_ms,end_ms,discount_bps,total_units,reserved_units)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8)`,
          [tenantId, streamId, sequence, allocation.lot.id, String(allocation.start), String(allocation.end),
            allocation.lot.discount_bps, String(allocation.units)])
          await tx.query('UPDATE billing_credit_lots SET reserved_units=reserved_units+$3 WHERE tenant_id=$1 AND id=$2',
            [tenantId, allocation.lot.id, String(allocation.units)])
        }
        return streamView(row, wallet)
      })
    },

    async progress({ tenantId, streamId, playedMs, terminal = false, reason = '' }) {
      id(tenantId); streamName(streamId); milliseconds(playedMs, '已播放时长')
      if (typeof terminal !== 'boolean') fail(400, '播放结束状态无效')
      reason = text(reason, '结束原因', 120, { empty: true })
      return database.withTenant(tenantId, async tx => {
        // Recheck trusted account identity on every receipt, including streams
        // begun before promotion. A client-supplied exemption is never read.
        if (await isInternalTenant(tx, tenantId)) {
          return { streamId, playedMs, terminal, reason, exhausted: false, billingExempt: true }
        }
        let wallet = await openWallet(tx, tenantId)
        const stream = (await tx.query('SELECT * FROM billing_streams WHERE tenant_id=$1 AND stream_id=$2 FOR UPDATE', [tenantId, streamId])).rows[0]
        if (!stream) fail(404, '未找到此播放账单')
        if (stream.terminal) return streamView(stream, wallet)
        const previous = BigInt(stream.played_ms)
        const played = BigInt(Math.max(Number(previous), Math.min(playedMs, Number(stream.allowed_duration_ms))))
        const delta = played - previous
        const allocations = (await tx.query(`SELECT * FROM billing_stream_allocations
          WHERE tenant_id=$1 AND stream_id=$2 ORDER BY sequence`, [tenantId, streamId])).rows
        const slices = []
        if (delta > 0n && stream.billing_model === 'legacy') {
          const gross = delta * BigInt(stream.rate_units_per_ms)
          const net = gross * BigInt(stream.discount_bps) / 10000n
          let pending = net
          for (const allocation of allocations) {
            const reserved = BigInt(allocation.reserved_units), take = pending < reserved ? pending : reserved
            await consumeAllocation(tx, tenantId, streamId, allocation, take)
            pending -= take
          }
          if (pending !== 0n) throw new Error('Playback allocation is inconsistent')
          slices.push({ duration: delta, gross, net, discountBps: stream.discount_bps })
        } else if (delta > 0n) {
          for (const allocation of allocations) {
            const start = previous > BigInt(allocation.start_ms) ? previous : BigInt(allocation.start_ms)
            const end = played < BigInt(allocation.end_ms) ? played : BigInt(allocation.end_ms)
            if (end <= start) continue
            const duration = end - start, gross = duration * BigInt(stream.rate_units_per_ms)
            const net = gross * BigInt(allocation.discount_bps) / 10000n
            await consumeAllocation(tx, tenantId, streamId, allocation, net)
            slices.push({ duration, gross, net, discountBps: allocation.discount_bps })
          }
        }
        const net = slices.reduce((total, slice) => total + slice.net, 0n)
        if (delta > 0n) {
          wallet = (await tx.query('UPDATE billing_wallets SET balance_units=balance_units-$2,updated_at=now() WHERE tenant_id=$1 RETURNING *', [tenantId, String(net)])).rows[0]
          for (const slice of slices) {
            await tx.query(`INSERT INTO billing_ledger(id,tenant_id,kind,stream_id,category,room_snapshot_id,room_name,
              duration_ms,gross_units,discount_bps,saved_units,net_units,balance_units)
              VALUES($1,$2,'usage',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
            [randomUUID(), tenantId, streamId, stream.category, stream.room_snapshot_id, stream.room_name,
              String(slice.duration), String(slice.gross), slice.discountBps, String(slice.gross-slice.net), String(slice.net), String(wallet.balance_units)])
          }
        }
        const finished = terminal || played >= BigInt(stream.allowed_duration_ms)
        if (finished) await releaseAllocations(tx, tenantId, streamId)
        const row = (await tx.query(`UPDATE billing_streams SET played_ms=$3,reserved_units=$4,terminal=$5,
          reason=$6,updated_at=now() WHERE tenant_id=$1 AND stream_id=$2 RETURNING *`,
        [tenantId, streamId, String(played), finished ? '0' : String(BigInt(stream.reserved_units)-net), finished,
          finished && !reason ? (Number(stream.allowed_duration_ms) < Number(stream.duration_ms) ? 'balance_exhausted' : 'completed') : reason])).rows[0]
        return streamView(row, wallet)
      })
    },

    async credit({ tenantId, actorUserId, amount, discountBps, note = '', idempotencyKey }) {
      id(tenantId); id(actorUserId)
      const units = parseCredit(amount)
      // Beans are granted at face value: a customer who pays for 600 may be
      // given 700, but that is expressed as a 700 credit, never as a 折 price.
      // A caller still asking for a discount is told so instead of being
      // silently charged full price.
      if (discountBps !== undefined && discountBps !== 10000) fail(400, '充值折扣已取消，填写的豆数即为到账豆数')
      note = text(note, '充值备注', 500, { empty: true })
      idempotencyKey = text(idempotencyKey, '充值请求标识', 128, { trim: false })
      await requirePlatformAdmin(database, actorUserId)
      await audit?.prepare({ tenantId, eventType: 'billing.credit_added' })
      return database.withTenant(tenantId, async tx => {
        await requirePlatformAdmin(tx, actorUserId, { lock: true })
        let wallet = await openWallet(tx, tenantId)
        const previous = (await tx.query(`SELECT ledger.*,lot.remaining_units AS lot_remaining_units,lot.reserved_units AS lot_reserved_units,
          lot.revoked_at AS lot_revoked_at,lot.revoked_units AS lot_revoked_units FROM billing_ledger ledger
          LEFT JOIN billing_credit_lots lot ON lot.tenant_id=ledger.tenant_id AND lot.id=ledger.id
          WHERE ledger.tenant_id=$1 AND idempotency_key=$2`, [tenantId, idempotencyKey])).rows[0]
        if (previous) {
          if (BigInt(previous.credit_units) !== units || previous.note !== note) fail(409, '同一充值请求标识不能用于不同金额或备注')
          return { wallet: await walletView(tx, tenantId, wallet), credit: ledgerView(previous), replayed: true }
        }
        wallet = (await tx.query(`UPDATE billing_wallets SET balance_units=balance_units+$2,
          first_topup_at=coalesce(first_topup_at,now()),updated_at=now() WHERE tenant_id=$1 RETURNING *`, [tenantId, String(units)])).rows[0]
        const row = (await tx.query(`INSERT INTO billing_ledger(id,tenant_id,kind,discount_bps,credit_units,balance_units,idempotency_key,note,actor_user_id)
          VALUES($1,$2,'credit',10000,$3,$4,$5,$6,$7) RETURNING *`,
        [randomUUID(), tenantId, String(units), String(wallet.balance_units), idempotencyKey, note, actorUserId])).rows[0]
        await tx.query(`INSERT INTO billing_credit_lots(id,tenant_id,original_units,remaining_units,discount_bps)
          VALUES($1,$2,$3,$3,10000)`, [row.id, tenantId, String(units)])
        row.lot_remaining_units = String(units)
        await audit?.recordWithinTenant(tx, { tenantId, actorUserId, targetId: row.id, eventType: 'billing.credit_added', outcome: 'success' })
        return { wallet: await walletView(tx, tenantId, wallet), credit: ledgerView(row), replayed: false }
      })
    },

    // Cancels one specific top-up record. This is not a balance adjustment: the
    // credit stays in history as cancelled, a reversal entry names it, and the
    // lot it funded can never be spent again. Only the unused remainder comes
    // back, because beans already spent on real playback cannot be un-spent.
    async revokeCredit({ tenantId, creditId, actorUserId, note = '' }) {
      id(tenantId); id(creditId); id(actorUserId)
      note = text(note, '撤销说明', 500, { empty: true })
      await requirePlatformAdmin(database, actorUserId)
      await audit?.prepare({ tenantId, eventType: 'billing.credit_revoked' })
      return database.withTenant(tenantId, async tx => {
        await requirePlatformAdmin(tx, actorUserId, { lock: true })
        let wallet = await openWallet(tx, tenantId)
        const credit = (await tx.query(`SELECT * FROM billing_ledger WHERE tenant_id=$1 AND id=$2 AND kind='credit'`, [tenantId, creditId])).rows[0]
        if (!credit) fail(404, '未找到这笔充值')
        const lot = (await tx.query('SELECT * FROM billing_credit_lots WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [tenantId, creditId])).rows[0]
        if (!lot) fail(404, '未找到这笔充值')
        const existing = (await tx.query(`SELECT * FROM billing_ledger WHERE tenant_id=$1 AND revoked_credit_id=$2`, [tenantId, creditId])).rows[0]
        if (existing) {
          return { wallet: await walletView(tx, tenantId, wallet), credit: ledgerView({ ...credit, ...lotView(lot) }),
            reversal: ledgerView(existing), replayed: true }
        }
        if (lot.revoked_at) fail(409, '这笔充值已撤销')
        if (BigInt(lot.reserved_units) > 0n) fail(409, '这笔充值有正在播放的用量，请先停止播放后再撤销')
        const remaining = BigInt(lot.remaining_units)
        if (remaining <= 0n) fail(409, '这笔充值已全部用完，无法撤销')
        const balance = BigInt(wallet.balance_units)
        if (remaining > balance) throw new Error('Credit lot exceeds the wallet balance')
        wallet = (await tx.query(`UPDATE billing_wallets SET balance_units=balance_units-$2,updated_at=now()
          WHERE tenant_id=$1 RETURNING *`, [tenantId, String(remaining)])).rows[0]
        const revokedLot = (await tx.query(`UPDATE billing_credit_lots SET remaining_units=0,revoked_units=$3,revoked_at=now()
          WHERE tenant_id=$1 AND id=$2 RETURNING *`, [tenantId, creditId, String(remaining)])).rows[0]
        const row = (await tx.query(`INSERT INTO billing_ledger(id,tenant_id,kind,discount_bps,revoked_units,revoked_credit_id,balance_units,note,actor_user_id)
          VALUES($1,$2,'revoke',10000,$3,$4,$5,$6,$7) RETURNING *`,
        [randomUUID(), tenantId, String(remaining), creditId, String(wallet.balance_units), note, actorUserId])).rows[0]
        await audit?.recordWithinTenant(tx, { tenantId, actorUserId, targetId: creditId, eventType: 'billing.credit_revoked', outcome: 'success' })
        return { wallet: await walletView(tx, tenantId, wallet), credit: ledgerView({ ...credit, ...lotView(revokedLot) }),
          reversal: ledgerView(row), replayed: false }
      })
    },

    async summary({ tenantId, actorUserId, period = 'month', page = 1, anchor, now = new Date() }) {
      id(tenantId)
      if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000) fail(400, '分页参数无效')
      const bounds = billingPeriod(period, now, anchor)
      return database.withTenant(tenantId, async tx => {
        if (actorUserId) await requirePlatformAdmin(tx, id(actorUserId), { lock: true })
        // Same lock order as all writes; totals, wallet and rows share a snapshot.
        const wallet = await openWallet(tx, tenantId)
        const params = [tenantId, bounds.start, bounds.end]
        const totals = (await tx.query(`SELECT ${aggregateColumns} FROM billing_ledger WHERE tenant_id=$1 AND created_at >= $2 AND created_at < $3`, params)).rows[0]
        const allTime = (await tx.query(`SELECT ${aggregateColumns} FROM billing_ledger WHERE tenant_id=$1`, [tenantId])).rows[0]
        const grouped = (await tx.query(`SELECT category,${aggregateColumns} FROM billing_ledger WHERE tenant_id=$1
          AND created_at >= $2 AND created_at < $3 AND kind='usage' GROUP BY category`, params)).rows
        // Checkpoints are durable accounting entries, but a customer sees one
        // consumption row per playback in this period. Keep its latest balance
        // and timestamp while summing only the receipts inside these bounds.
        const ledger = (await tx.query(`WITH grouped_receipts AS (
          SELECT *,sum(duration_ms) OVER playback AS grouped_duration_ms,
            sum(gross_units) OVER playback AS grouped_gross_units,
            sum(saved_units) OVER playback AS grouped_saved_units,
            sum(net_units) OVER playback AS grouped_net_units,
            min(discount_bps) OVER playback AS min_discount_bps,max(discount_bps) OVER playback AS max_discount_bps,
            row_number() OVER (PARTITION BY kind,coalesce(stream_id,id::text) ORDER BY created_at DESC,id DESC) AS latest
          FROM billing_ledger WHERE tenant_id=$1 AND created_at >= $2 AND created_at < $3
          WINDOW playback AS (PARTITION BY kind,coalesce(stream_id,id::text))
        ) SELECT id,kind,stream_id,category,room_snapshot_id,room_name,
          grouped_duration_ms AS duration_ms,grouped_gross_units AS gross_units,
          CASE WHEN min_discount_bps=max_discount_bps THEN min_discount_bps ELSE NULL END AS discount_bps,
          grouped_saved_units AS saved_units,grouped_net_units AS net_units,
          credit_units,revoked_units,revoked_credit_id,balance_units,note,created_at
        FROM grouped_receipts WHERE latest=1
        ORDER BY created_at DESC,id DESC LIMIT $4 OFFSET $5`, [...params, PAGE_SIZE + 1, (page-1)*PAGE_SIZE])).rows
        const visible = ledger.slice(0, PAGE_SIZE)
        const credits = visible.filter(row => row.kind === 'credit').map(row => row.id)
        const lots = credits.length ? (await tx.query(`SELECT id,remaining_units,reserved_units,revoked_at,revoked_units
          FROM billing_credit_lots WHERE tenant_id=$1 AND id=ANY($2::uuid[])`, [tenantId, credits])).rows : []
        const publicLedger = visible.map(row => {
          const lot = lots.find(lot => lot.id === row.id)
          return ledgerView({ ...row, ...(lot ? lotView(lot) : {}) })
        })
        return { unitScale: String(BEAN_UNITS), wallet: await walletView(tx, tenantId, wallet), period: bounds,
          totals: aggregateView(totals), allTime: aggregateView(allTime),
          categories: categories.map(category => ({ category, ...aggregateView(grouped.find(row => row.category === category)) })),
          ledger: publicLedger, page, pageSize: PAGE_SIZE, hasMore: ledger.length > PAGE_SIZE }
      })
    },
  }
}

export async function registerBilling(app, { enforcePlayback = false } = {}) {
  const service = createBillingService({ database: app.database, audit: app.audit })
  if (enforcePlayback) app.decorate('billing', service)
  const query = request => {
    object(request.query, ['period', 'page', 'anchor'])
    const page = request.query.page ?? '1'
    if (typeof page !== 'string' || !/^[1-9]\d{0,5}$/.test(page)) fail(400, '分页参数无效')
    return { period: request.query.period ?? 'month', page: Number(page), anchor: request.query.anchor }
  }
  app.get('/api/v1/billing', request => service.summary({ tenantId: request.auth.tenantId, ...query(request) }))
  app.get('/api/v1/admin/customers/:tenantId/billing', request => service.summary({
    tenantId: id(request.params.tenantId), actorUserId: request.auth.userId, ...query(request) }))
  app.post('/api/v1/admin/customers/:tenantId/billing/credits', async (request, reply) => {
    object(request.body, ['amount', 'discountBps', 'note', 'idempotencyKey'], ['amount', 'idempotencyKey'])
    const result = await service.credit({ ...request.body, tenantId: id(request.params.tenantId), actorUserId: request.auth.userId })
    reply.code(result.replayed ? 200 : 201)
    return result
  })
  app.post('/api/v1/admin/customers/:tenantId/billing/credits/:creditId/revoke', async (request, reply) => {
    object(request.body ?? {}, ['note'])
    const result = await service.revokeCredit({ tenantId: id(request.params.tenantId),
      creditId: id(request.params.creditId), actorUserId: request.auth.userId, note: request.body?.note })
    reply.code(result.replayed ? 200 : 201)
    return result
  })
  return service
}
