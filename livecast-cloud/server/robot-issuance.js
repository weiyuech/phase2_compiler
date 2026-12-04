import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { requirePlatformAdmin } from './admin.js'
import { requireSet } from './profiles.js'
import { deviceCode } from './runtime/robot-gateway.js'
import { fail, id, object, text } from './validation.js'

const fullId = /^[0-9A-F]{12}$/
const shortCode = /^LC-[0-9A-F]{4}-[0-9A-F]{4}$/
const conflict = () => fail(409, '设备编号或短设备码已登记，请核对后重试。已有设备密钥保持有效。')
const eventType = 'admin.device_issued'

function identity(row) {
  return { deviceId: row.device_id, deviceCode: row.device_code, tenantId: row.tenant_id, name: row.name }
}

export async function authenticateIssuedRobot(database, deviceId, tokenHash) {
  if (typeof deviceId !== 'string' || !fullId.test(deviceId) ||
      typeof tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(tokenHash)) return null
  const { rows } = await database.query('SELECT * FROM public.livecast_authenticate_robot($1,$2)', [deviceId, tokenHash])
  return rows[0] ? identity(rows[0]) : null
}

export async function listIssuedRobots(tx, tenantId, value) {
  const { rows } = await tx.query(`SELECT device_id,device_code,tenant_id,name FROM issued_robot_devices
    WHERE tenant_id=$1${value === undefined ? '' : ' AND (device_id=$2 OR device_code=$2)'} ORDER BY device_id`,
    value === undefined ? [tenantId] : [tenantId, value])
  return rows.map(identity)
}

export async function lookupIssuedRobots(tx, actorUserId, value) {
  if (!fullId.test(value) && !shortCode.test(value)) return []
  const { rows } = await tx.query('SELECT * FROM public.livecast_admin_lookup_robot($1,$2)', [actorUserId, value])
  return rows.map(identity)
}

export async function issuedRobotInventoryOverlaps(database, inventory) {
  if (!inventory.length) return false
  const codes = inventory.map(row => deviceCode(row.deviceId))
  const { rows } = await database.query('SELECT public.livecast_robot_inventory_overlaps($1::text[]) AS overlaps', [codes])
  return rows[0].overlaps
}

function parseDevice(row, single) {
  object(row, single ? ['deviceId', 'name', 'roomId'] : ['deviceId', 'name'], ['deviceId'])
  const deviceId = typeof row.deviceId === 'string' ? row.deviceId.trim().toUpperCase() : ''
  if (!fullId.test(deviceId)) fail(400, '签发需要完整的 12 位十六进制设备编号')
  const code = deviceCode(deviceId)
  return { deviceId, deviceCode: code, name: row.name === undefined ? code : text(row.name, '设备名称', 80),
    roomId: row.roomId === undefined ? null : id(row.roomId).toLowerCase() }
}

export function registerRobotIssuance(app, { inventory = [], readVendor } = {}) {
  const fileCodes = new Set(inventory.map(row => deviceCode(row.deviceId)))
  const path = '/api/v1/admin/customers/:tenantId/devices/issue'

  async function issue(request, reply, single) {
    reply.header('Cache-Control', 'no-store')
    const actorUserId = request.auth.userId
    await requirePlatformAdmin(app.database, actorUserId)
    const tenantId = id(request.params.tenantId).toLowerCase()
    if (!single) {
      object(request.body, ['devices'], ['devices'])
      if (!Array.isArray(request.body.devices) || request.body.devices.length < 1 || request.body.devices.length > 100) {
        fail(400, '每批须包含 1 至 100 台设备')
      }
    }
    const entries = (single ? [request.body] : request.body.devices).map(row => parseDevice(row, single))
    const codes = new Set(entries.map(row => row.deviceCode))
    if (codes.size !== entries.length || entries.some(row => fileCodes.has(row.deviceCode))) conflict()
    const snapshot = await readVendor?.()
    if (snapshot && ([...snapshot.devices.values()].some(row => codes.has(row.deviceCode)) ||
      entries.some(row => snapshot.reservedCodes?.has(row.deviceCode)))) conflict()

    const roomId = single ? entries[0].roomId : null
    await app.audit.prepare({ tenantId, eventType, reserve: entries.length + Number(Boolean(roomId)) })
    // Order global short-code reservations consistently across concurrent batches.
    const ordered = [...entries].sort((a, b) => a.deviceCode.localeCompare(b.deviceCode))
    try {
      await app.database.withTenant(tenantId, async tx => {
        await requirePlatformAdmin(tx, actorUserId, { lock: true })
        if (!(await tx.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [tenantId])).rows.length) fail(404, '未找到此客户')
        if (roomId) {
          await requireSet(tx, tenantId, roomId, { lock: true })
          const bound = await tx.query('SELECT 1 FROM robot_room_bindings WHERE tenant_id=$1 AND room_id=$2', [tenantId, roomId])
          if (bound.rows.length) fail(409, '此直播间已有绑定设备，请选择空闲直播间')
        }
        for (const entry of ordered) {
          const targetId = randomUUID(), token = randomBytes(32).toString('base64url')
          const tokenHash = createHash('sha256').update(token).digest('hex')
          await tx.query(`INSERT INTO issued_robot_devices(id,tenant_id,device_id,name,token_hash,issued_by)
            VALUES($1,$2,$3,$4,$5,$6)`, [targetId, tenantId, entry.deviceId, entry.name, tokenHash, actorUserId])
          await app.audit.recordWithinTenant(tx, { tenantId, actorUserId, targetId, eventType, outcome: 'success' })
          entry.token = token
        }
        // Report stored conflicts before an observation outage. A new issue can
        // proceed only after checking the configured vendor's current inventory.
        if (snapshot?.status === 'unavailable') throw Object.assign(new Error('Vendor inventory unavailable'), { code: 'VENDOR_INVENTORY_UNAVAILABLE' })
        if (roomId) {
          await tx.query('INSERT INTO robot_room_bindings(tenant_id,room_id,device_id) VALUES($1,$2,$3)',
            [tenantId, roomId, entries[0].deviceId])
          await app.audit.recordWithinTenant(tx, { tenantId, actorUserId, targetId: roomId,
            eventType: 'admin.device_binding_changed', outcome: 'success' })
        }
      })
    } catch (error) {
      if (['23505', '23P01'].includes(error.code)) conflict()
      if (error.code === 'VENDOR_INVENTORY_UNAVAILABLE') {
        return reply.code(503).send({ error: '厂商设备清单暂不可用，请稍后重新签发' })
      }
      throw error
    }
    reply.code(201)
    return single ? { device: entries[0] } : { devices: entries }
  }

  app.post(path, (request, reply) => issue(request, reply, true))
  app.post(path + '/batch', (request, reply) => issue(request, reply, false))

  // RFC 7009 section 2.2: revoking an unknown or already-revoked credential is
  // still HTTP 200. The desired state (no valid credential) already holds.
  const revokePath = '/api/v1/admin/customers/:tenantId/devices/revoke'
  app.post(revokePath, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    object(request.body, ['deviceId', 'reason'], ['deviceId'])
    const actorUserId = request.auth.userId
    const tenantId = id(request.params.tenantId).toLowerCase()
    const value = String(request.body.deviceId || '').trim().toUpperCase()
    if (!fullId.test(value) && !shortCode.test(value)) fail(400, '请提供完整设备编号或短设备码')
    const reason = request.body.reason === undefined ? null
      : text(request.body.reason, '吊销原因', 200, { empty: true }) || null
    await app.audit.prepare({ tenantId, eventType: 'admin.device_binding_changed' })
    return app.database.withTenant(tenantId, async tx => {
      await requirePlatformAdmin(tx, actorUserId, { lock: true })
      const tenant = await tx.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [tenantId])
      if (!tenant.rows.length) fail(404, '未找到此客户')
      const found = await tx.query(`SELECT id,device_id,device_code,name FROM issued_robot_devices
        WHERE tenant_id=$1 AND (device_id=$2 OR device_code=$2)`, [tenantId, value])
      if (!found.rows.length) return { revoked: false, deviceId: value }
      const row = found.rows[0]
      // A bound device must be unbound before its credential can be revoked.
      await tx.query('DELETE FROM robot_room_bindings WHERE tenant_id=$1 AND device_id=$2', [tenantId, row.device_id])
      // Tombstone without storing a usable hash. The live row (and therefore
      // the only authenticatable hash) is deleted below in the same tx.
      await tx.query(`INSERT INTO revoked_robot_devices
        (id,tenant_id,device_id,device_code,name,token_hash_burned,revoked_by,reason)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [randomUUID(), tenantId, row.device_id, row.device_code,
          row.name, '0'.repeat(64), actorUserId, reason])
      await tx.query('DELETE FROM issued_robot_devices WHERE id=$1', [row.id])
      // Release the short code so a different account can issue this board.
      await tx.query('SELECT livecast_release_robot_code($1)', [row.device_code])
      await app.audit.recordWithinTenant(tx, { tenantId, actorUserId, targetId: row.id,
        eventType: 'admin.device_binding_changed', outcome: 'success' })
      return { revoked: true, deviceId: row.device_id, deviceCode: row.device_code }
    })
  })
}
