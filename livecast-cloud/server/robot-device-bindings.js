import { randomUUID } from 'node:crypto'
import { requirePlatformAdmin } from './admin.js'
import { liveRoomRoutes } from './live-room-scope.js'
import { requireSet } from './profiles.js'
import { deviceCode } from './runtime/robot-gateway.js'
import { listIssuedRobots, lookupIssuedRobots } from './robot-issuance.js'
import { fail, id, object } from './validation.js'

const conflict = () => fail(409, '设备归属冲突，请联系平台核对完整设备编号')
const ambiguous = () => fail(409, '短设备码有歧义，请输入完整 12 位设备编号')
const unknown = () => fail(404, '设备尚未分配给当前账号，请联系平台登记完整设备编号')

function selector(body) {
  object(body, ['deviceCode', 'deviceId', 'rebind'])
  if (body.rebind !== undefined && typeof body.rebind !== 'boolean') fail(400, '改绑标记须为布尔值')
  if (('deviceCode' in body) === ('deviceId' in body)) fail(400, '请提供设备码或完整设备编号中的一个')
  const input = body.deviceId ?? body.deviceCode
  const value = typeof input === 'string' && input.trim().toUpperCase()
  if (!value || !/^(?:[0-9A-F]{12}|LC-[0-9A-F]{4}-[0-9A-F]{4})$/.test(value)) fail(400, '请输入完整 12 位设备编号或 LC-XXXX-XXXX 设备码')
  return value
}

async function assignments(tx, tenantId) {
  return (await tx.query(`SELECT a.*, b.room_id FROM vendor_robot_assignments a
    LEFT JOIN robot_room_bindings b ON b.tenant_id=a.tenant_id AND b.vendor_assignment_id=a.id
    WHERE a.tenant_id=$1 ORDER BY a.device_code,a.id`, [tenantId])).rows
}

function matchingIds(code, snapshot, inventory, rows) {
  return new Set([...snapshot.devices.values(), ...inventory, ...rows.map(row => ({deviceCode: row.device_code, deviceId: row.device_id}))]
    .filter(device => device.deviceCode === code && device.deviceId).map(device => device.deviceId))
}

function resolution(row, snapshot, inventory) {
  let deviceId = row.device_id
  if (!deviceId) {
    const ids = matchingIds(row.device_code, snapshot, inventory, [])
    if (ids.size > 1) return { status: 'ambiguous' }
    deviceId = [...ids][0]
  }
  const native = inventory.find(device => device.deviceId === deviceId)
  if (native && (native.tenantId !== row.tenant_id || !row.matched)) return { status: 'conflict' }
  if (row.matched || snapshot.devices.has(deviceId)) return { status: 'matched', deviceId }
  return { status: 'pending' }
}

function vendorDevice(row, match, snapshot, playbackInfo) {
  const online = match.status === 'matched' && snapshot.status === 'available'
    ? snapshot.devices.get(row.device_id)?.online === true : null
  return { source: 'vendor', deviceId: row.device_id, deviceCode: row.device_code, roomId: row.room_id || null,
    name: row.device_code, online, matchStatus: match.status,
    playbackAvailable: false, playback: { status: 'idle' }, ...(match.status === 'matched' && playbackInfo(row)) }
}

async function confirm(tx, row, deviceId) {
  await tx.query('UPDATE vendor_robot_assignments SET device_id=$3,matched=true WHERE tenant_id=$1 AND id=$2',
    [row.tenant_id, row.id, deviceId])
  Object.assign(row, { device_id: deviceId, matched: true })
}

export function registerRobotDeviceBindings(app, { inventory, readVendor, capabilitiesFor, preferNative, publicNative, vendorPlayback, refreshPlayback, serial, bindingChanged }) {
  const scoped = (tenantId, fn) => app.database.withTenant(tenantId, fn)
  async function scope(request) {
    const managed = request.params.tenantId !== undefined
    if (managed) await requirePlatformAdmin(app.database, request.auth.userId)
    const tenantId = managed ? id(request.params.tenantId).toLowerCase() : request.auth.tenantId
    const admin = managed || request.auth.user.platformAdmin
    return { tenantId, managed, admin, actorUserId: request.auth.userId,
      eventType: admin ? 'admin.device_binding_changed' : 'configuration.updated' }
  }
  async function lock(tx, context, roomId) {
    if (context.admin) await requirePlatformAdmin(tx, context.actorUserId, { lock: true })
    const tenant = await tx.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [context.tenantId])
    if (!tenant.rows.length) fail(404, '未找到此客户')
    if (roomId) await requireSet(tx, context.tenantId, roomId)
  }
  const record = (tx, context, targetId) => app.audit.recordWithinTenant(tx, {
    tenantId: context.tenantId, actorUserId: context.actorUserId, eventType: context.eventType, targetId, outcome: 'success' })
  const prepare = context => app.audit.prepare({ tenantId: context.tenantId, eventType: context.eventType })

  async function list(request) {
    const context = await scope(request), { tenantId } = context
    const [snapshot] = await Promise.all([readVendor(), refreshPlayback()])
    const pending = await scoped(tenantId, tx => assignments(tx, tenantId))
    if (pending.some(row => !row.matched && resolution(row, snapshot, inventory).status === 'matched')) await prepare(context)
    return scoped(tenantId, async tx => {
      await lock(tx, context)
      const rows = await assignments(tx, tenantId)
      const pairs = (await tx.query('SELECT device_id,room_id FROM robot_room_bindings WHERE tenant_id=$1 AND device_id IS NOT NULL', [tenantId])).rows
      const nativeBindings = new Map(pairs.map(pair => [pair.device_id, pair]))
      const nativeInventory = inventory.concat(await listIssuedRobots(tx, tenantId))
      const ownNative = nativeInventory.filter(device => device.tenantId === tenantId)
      const nativeById = new Map(ownNative.map(device => [device.deviceId, device]))
      const vendorBound = new Set(rows.filter(row => row.matched && row.room_id).map(row => row.device_id))
      const devices = ownNative.filter(device => !vendorBound.has(device.deviceId))
        .map(device => publicNative(device, nativeBindings.get(device.deviceId)))
      for (const row of rows) {
        const native = nativeById.get(row.device_id)
        if (row.matched && native) {
          if (!row.room_id) continue
          if (preferNative(native)) {
            devices.push(publicNative(native, row))
            continue
          }
        }
        // Database reservations prevent issued board codes from overlapping
        // vendor assignments. File identities can still overlap legacy boards.
        const match = resolution(row, snapshot, inventory)
        if (!row.matched && match.status === 'matched') {
          await confirm(tx, row, match.deviceId)
          await record(tx, context, row.room_id || row.id)
        }
        devices.push(vendorDevice(row, match, snapshot, vendorPlayback))
      }
      const capabilities = capabilitiesFor(ownNative.length > 0)
      return { enabled: capabilities.gateway, capabilities, vendorSource: snapshot.status, devices }
    })
  }

  async function select(tx, context, value, snapshot) {
    const rows = await assignments(tx, context.tenantId)
    const isShort = value.startsWith('LC-'), code = isShort ? value : deviceCode(value)
    const issued = context.admin ? await lookupIssuedRobots(tx, context.actorUserId, value)
      : await listIssuedRobots(tx, context.tenantId, value)
    const nativeInventory = inventory.concat(issued)
    const ownNative = nativeInventory.filter(device => device.tenantId === context.tenantId)
    const ownedRows = rows.filter(row => isShort ? row.device_code === code : row.device_id === value)
    const ownsNative = ownNative.some(device => (isShort ? device.deviceCode : device.deviceId) === value)
    if (!context.admin && !ownedRows.length && !ownsNative) unknown()

    let full = isShort ? null : value
    if (isShort) {
      const ids = matchingIds(code, snapshot, nativeInventory, rows)
      if (ids.size > 1) ambiguous()
      full = [...ids][0] || null
    }
    const native = nativeInventory.find(device => device.deviceId === full)
    if (native) {
      if (native.tenantId !== context.tenantId) conflict()
      const overlap = ownedRows.find(row => row.matched && row.device_id === full)
      if (ownedRows.length && !overlap) conflict()
      if (overlap?.room_id) return { row: overlap, native }
      return { native }
    }

    let row = rows.find(row => full && row.device_id === full) || rows.find(row => !row.device_id && row.device_code === code)
    const matched = !!full && snapshot.devices.has(full)
    let changed = false
    if (!row) {
      if (!context.admin) unknown()
      row = (await tx.query(`INSERT INTO vendor_robot_assignments(id,tenant_id,device_code,device_id,matched)
        VALUES($1,$2,$3,$4,$5) RETURNING *`, [randomUUID(), context.tenantId, code, full, matched])).rows[0]
      changed = true
    } else if (!row.matched && matched) {
      await confirm(tx, row, full)
      changed = true
    } else if (!row.device_id && full) {
      if (!context.admin) unknown()
      await tx.query('UPDATE vendor_robot_assignments SET device_id=$3 WHERE tenant_id=$1 AND id=$2', [context.tenantId, row.id, full])
      row.device_id = full
      changed = true
    }
    return { row, changed }
  }

  async function bind(request) {
    const value = selector(request.body), context = await scope(request)
    const { tenantId } = context, roomId = id(request.params.roomId).toLowerCase()
    const snapshot = await readVendor()
    await prepare(context)
    return serial(tenantId, async () => {
      let result
      try {
        result = await scoped(tenantId, async tx => {
          await lock(tx, context, roomId)
          const { native, row, changed } = await select(tx, context, value, snapshot)
          const fullId = native?.deviceId || (row?.matched && row.device_id) || null
          const nativeId = row ? null : native.deviceId, vendorId = row?.id || null
          const existing = (await tx.query(`SELECT b.*,a.device_id AS vendor_device_id FROM robot_room_bindings b
            LEFT JOIN vendor_robot_assignments a ON a.tenant_id=b.tenant_id AND a.id=b.vendor_assignment_id AND a.matched
            WHERE b.tenant_id=$1 AND (b.room_id=$2 OR b.device_id=$3 OR a.device_id=$3 OR b.vendor_assignment_id=$4) FOR UPDATE OF b`,
            [tenantId, roomId, fullId, vendorId])).rows
          const identical = existing.length === 1 && existing[0].room_id === roomId &&
            existing[0].device_id === nativeId && existing[0].vendor_assignment_id === vendorId
          const affected = new Map()
          if (!identical) {
            if (existing.length && request.body.rebind !== true) fail(409, '设备或直播间已有绑定，请确认后使用明确改绑操作')
            if (existing.length) await tx.query('DELETE FROM robot_room_bindings WHERE tenant_id=$1 AND room_id=ANY($2::uuid[])',
              [tenantId, existing.map(pair => pair.room_id)])
            await tx.query(`INSERT INTO robot_room_bindings(tenant_id,room_id,device_id,vendor_assignment_id)
              VALUES($1,$2,$3,$4)`, [tenantId, roomId, nativeId, vendorId])
            for (const pair of existing) {
              const deviceId = pair.device_id || pair.vendor_device_id
              if (deviceId) affected.set(deviceId, pair.room_id)
            }
            if (fullId && !affected.has(fullId)) affected.set(fullId, roomId)
          }
          if (!identical || changed) await record(tx, context, roomId)
          const device = native && (!row || preferNative(native)) ? publicNative(native, { room_id: roomId })
            : vendorDevice({ ...row, room_id: roomId }, resolution(row, snapshot, inventory), snapshot, vendorPlayback)
          return { affected, device }
        })
      } catch (error) {
        if (['23505','23P01'].includes(error.code)) conflict()
        throw error
      }
      for (const [deviceId, previousRoom] of result.affected) await bindingChanged(tenantId, deviceId, previousRoom, 'binding_changed')
      return { device: result.device, vendorSource: snapshot.status }
    })
  }

  async function unlink(request) {
    const context = await scope(request), { tenantId } = context, roomId = id(request.params.roomId).toLowerCase()
    await prepare(context)
    return serial(tenantId, async () => {
      const previous = await scoped(tenantId, async tx => {
        await lock(tx, context, roomId)
        const removed = (await tx.query(`DELETE FROM robot_room_bindings b WHERE tenant_id=$1 AND room_id=$2
          RETURNING device_id,(SELECT a.device_id FROM vendor_robot_assignments a
            WHERE a.id=b.vendor_assignment_id AND a.tenant_id=b.tenant_id AND a.matched) AS vendor_device_id`, [tenantId, roomId])).rows[0]
        if (removed) await record(tx, context, roomId)
        return removed
      })
      const deviceId = previous?.device_id || previous?.vendor_device_id
      if (deviceId) await bindingChanged(tenantId, deviceId, roomId, 'unbound')
      return { ok: true }
    })
  }
  // A vendor-assigned board has no issued credential to revoke. Releasing it
  // removes the account-level assignment and frees the short code so a
  // different tenant can bind the same board. Idempotent by design.
  app.post('/api/v1/admin/customers/:tenantId/devices/release', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    object(request.body, ['deviceId', 'reason'], ['deviceId'])
    await requirePlatformAdmin(app.database, request.auth.userId)
    const tenantId = id(request.params.tenantId).toLowerCase()
    const value = String(request.body.deviceId || '').trim().toUpperCase()
    if (!/^[0-9A-F]{12}$/.test(value) && !/^LC-[0-9A-F]{4}-[0-9A-F]{4}$/.test(value)) fail(400, '请提供完整设备编号或短设备码')
    const isShort = value.startsWith('LC-')
    const code = isShort ? value : deviceCode(value)
    const reason = request.body.reason === undefined ? null : String(request.body.reason).trim().slice(0, 200) || null
    await app.audit.prepare({ tenantId, eventType: 'admin.device_binding_changed' })
    return app.database.withTenant(tenantId, async tx => {
      await requirePlatformAdmin(tx, request.auth.userId, { lock: true })
      const tenant = await tx.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [tenantId])
      if (!tenant.rows.length) fail(404, '未找到此客户')
      const found = await tx.query(`SELECT a.* FROM vendor_robot_assignments a
        WHERE a.tenant_id=$1 AND (a.device_code=$2 OR a.device_id=$3)`, [tenantId, code, isShort ? null : value])
      if (!found.rows.length) return { released: false, deviceCode: code }
      // A short code can identify more than one board. Never release an
      // arbitrary match: require the full 12-digit id in that case.
      if (found.rows.length > 1 && isShort) fail(409, '短设备码对应多台设备，请使用完整 12 位编号')
      const row = found.rows[0]
      await tx.query('DELETE FROM robot_room_bindings WHERE tenant_id=$1 AND vendor_assignment_id=$2', [tenantId, row.id])
      await tx.query(`INSERT INTO released_vendor_devices(id,tenant_id,device_id,device_code,released_by,reason)
        VALUES($1,$2,$3,$4,$5,$6)`, [randomUUID(), tenantId, row.device_id || value, row.device_code, request.auth.userId, reason])
      await tx.query('DELETE FROM vendor_robot_assignments WHERE id=$1 AND tenant_id=$2', [row.id, tenantId])
      await tx.query('SELECT livecast_release_vendor_code($1)', [row.device_code])
      await app.audit.recordWithinTenant(tx, { tenantId, actorUserId: request.auth.userId,
        targetId: row.id, eventType: 'admin.device_binding_changed', outcome: 'success' })
      return { released: true, deviceId: row.device_id || value, deviceCode: row.device_code }
    })
  })

  app.post('/api/v1/admin/devices/lookup', async request => {
    await requirePlatformAdmin(app.database, request.auth.userId)
    object(request.body, ['deviceId','deviceCode'])
    const value = selector(request.body), short = value.startsWith('LC-')
    const code = short ? value : deviceCode(value)
    const snapshot = await readVendor()
    await requirePlatformAdmin(app.database, request.auth.userId)
    const nativeInventory = inventory.concat(await lookupIssuedRobots(app.database, request.auth.userId, value))
    const ids = matchingIds(code, snapshot, nativeInventory, [])
    const full = short ? (ids.size === 1 ? [...ids][0] : null) : value
    const native = nativeInventory.find(device => device.deviceId === full)
    const observed = snapshot.devices.get(full)
    return { deviceCode: code, deviceId: full, vendorSource: snapshot.status, source: native ? 'native' : 'vendor',
      matchStatus: short && ids.size > 1 ? 'ambiguous' : native || observed ? 'matched' : 'pending',
      online: native ? publicNative(native).online : observed?.online ?? null }
  })
  for (const path of ['/api/v1/devices','/api/v1/admin/customers/:tenantId/devices']) app.get(path, list)
  for (const prefix of liveRoomRoutes) {
    app.put(prefix + '/device', bind)
    app.delete(prefix + '/device', unlink)
  }
}
