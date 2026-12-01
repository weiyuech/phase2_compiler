import { createHash, generateKeyPairSync, randomBytes, randomUUID, verify } from 'node:crypto'
import pg from 'pg'
import { requirePlatformAdmin } from './admin.js'
import { fail, id, liveUrl, object } from './validation.js'

const pairEvent = 'admin.device_binding_changed'
const protocol = Object.freeze({ gatewayEnabled: false, connected: false, requiredTransport: 'wss', protocolVerified: false })

async function requireRegistryAdmin(tx, actorUserId) {
  try { await tx.query('SELECT public.authorize_device_registry_admin($1::uuid)', [id(actorUserId)]) }
  catch (error) {
    if (error.code === '42501') fail(403, '此操作仅限平台管理员')
    throw error
  }
}

/** Separate login only. Never grant livecast_device_registry to the web login. */
export async function createDeviceRegistryDatabase({ databaseUrl } = {}) {
  if (!databaseUrl) return null
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 5000 })
  try {
    const roles = await pool.query(`SELECT r.rolsuper,r.rolbypassrls,r.rolcreaterole,
      EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE c.relowner=r.oid AND n.nspname='public' AND c.relkind IN ('r','p')) AS owns_tables
      FROM pg_roles r WHERE r.rolname=current_user OR r.rolname='livecast_device_registry'`)
    const access = (await pool.query(`SELECT
      pg_has_role(current_user,'livecast_device_registry','MEMBER') AS registry,
      pg_has_role(current_user,'livecast_app','MEMBER') AS app,
      pg_has_role('livecast_app','livecast_device_registry','MEMBER') AS shared`)).rows[0]
    if (roles.rows.length !== 2 || roles.rows.some(row => row.rolsuper || row.rolbypassrls || row.rolcreaterole || row.owns_tables)
      || !access.registry || access.app || access.shared) throw new Error()
  } catch {
    await pool.end()
    throw new Error('Device registry requires a separate restricted non-owner database login')
  }
  return {
    async withTenant(tenantId, fn) {
      if (tenantId !== null) id(tenantId)
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query('SET LOCAL ROLE livecast_device_registry')
        await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId || ''])
        const result = await fn({ query: (sql, values = []) => client.query(sql, values) })
        await client.query('COMMIT')
        return result
      } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error }
      finally { client.release() }
    },
    close: () => pool.end(),
  }
}

/** Trusted provisioning operation, never a device self-registration endpoint.
 * The private key leaves this function once for secure physical provisioning;
 * callers must not log it, return it to a customer browser, or persist it.
 */
export async function provisionDeviceIdentity(tx, actorUserId) {
  await requireRegistryAdmin(tx, actorUserId)
  const deviceId = randomUUID()
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' })
  const fingerprint = createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex')
  await tx.query(`INSERT INTO device_identities(id,public_key_pem,public_key_fingerprint,provisioned_by)
    VALUES($1,$2,$3,$4)`, [deviceId, publicPem, fingerprint, actorUserId])
  return { deviceId, publicKeyFingerprint: fingerprint,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), authenticated: false, bound: false }
}

export async function readRoomDevicePairs(tx, tenantId) {
  const result = await tx.query(`SELECT r.id AS room_id,r.name,r.live_url,p.device_id,p.douyin_room_id,p.bound_at
    FROM rooms r LEFT JOIN room_device_pairs p ON p.tenant_id=r.tenant_id AND p.room_id=r.id
    WHERE r.tenant_id=$1 ORDER BY r.created_at,r.id LIMIT 100`, [id(tenantId)])
  return { ...protocol, rooms: result.rows.map(row => ({ roomId: row.room_id, name: row.name,
    liveUrl: row.live_url, deviceId: row.device_id, douyinRoomId: row.douyin_room_id,
    boundAt: row.bound_at, state: row.device_id ? 'bound_not_connected' : 'unbound' })) }
}

/** Route registration is deliberately separate from the dormant management
 * service. Authentication/CSRF still come from the host app's global hooks.
 * Admin reads require the host's active reauthentication + access audit flow.
 */
export async function registerDevicePairReads(app, { authorizeAdminRead } = {}) {
  app.get('/api/v1/device-pairs', request => app.database.withTenant(id(request.auth.tenantId),
    tx => readRoomDevicePairs(tx, request.auth.tenantId)))
  if (typeof authorizeAdminRead === 'function') {
    app.post('/api/v1/admin/customers/:tenantId/device-pairs/read', async request => {
      const tenantId = id(request.params.tenantId)
      await requirePlatformAdmin(app.database, request.auth.userId)
      if (await authorizeAdminRead(request, { tenantId }) !== true) fail(403, '请重新验证身份后查看设备配对')
      return app.database.withTenant(tenantId, async tx => {
        await requirePlatformAdmin(tx, request.auth.userId)
        return readRoomDevicePairs(tx, tenantId)
      })
    })
  }
}

/** No HTTP or WebSocket server is started here. requireVerifiedWss must inspect
 * a server-owned connection object from a future TLS gateway, never request JSON,
 * forwarded protocol headers, or a device's claim. Omission disables proof flow.
 */
export function createDevicePairService({ registry, audit, reauthenticate, requireVerifiedWss } = {}) {
  if (!registry?.withTenant || !audit?.prepare || !audit?.recordWithinTenant || typeof reauthenticate !== 'function') {
    throw new TypeError('Device management requires isolated registry, atomic audit and per-operation reauthentication')
  }
  async function authorize(request, tenantId) {
    await registry.withTenant(tenantId, tx => requirePlatformAdmin(tx, id(request.auth.userId)))
    if (await reauthenticate(request) !== true) fail(403, '设备管理需要重新验证身份')
    await audit.prepare({ tenantId, eventType: pairEvent })
  }
  async function wss(connection) {
    if (typeof requireVerifiedWss !== 'function' || await requireVerifiedWss(connection) !== true) {
      fail(503, '设备通道未通过 WSS 安全验收')
    }
  }
  const proofMessage = (deviceId, challengeId, nonce) => `miaofei-device-proof-v1\n${deviceId}\n${challengeId}\n${nonce}`
  return {
    async bind(request, { tenantId, roomId, deviceId, liveUrl: inputUrl }) {
      tenantId = id(tenantId); roomId = id(roomId); deviceId = id(deviceId)
      const canonicalUrl = liveUrl(inputUrl)
      if (!canonicalUrl) fail(400, '绑定前必须指定抖音直播间')
      await authorize(request, tenantId)
      try {
        return await registry.withTenant(tenantId, async tx => {
          await requireRegistryAdmin(tx, request.auth.userId)
          const room = await tx.query('SELECT id FROM rooms WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [tenantId, roomId])
          if (!room.rows.length) fail(404, '未找到此直播间')
          await tx.query('UPDATE rooms SET live_url=$3,updated_at=now() WHERE tenant_id=$1 AND id=$2', [tenantId, roomId, canonicalUrl])
          await tx.query(`INSERT INTO room_device_pairs(tenant_id,room_id,device_id,douyin_room_id,bound_by)
            VALUES($1,$2,$3,$4,$5)`, [tenantId, roomId, deviceId, canonicalUrl.split('/').pop(), request.auth.userId])
          await audit.recordWithinTenant(tx, { tenantId, eventType: pairEvent, actorUserId: request.auth.userId,
            targetId: roomId, outcome: 'success' })
          return { roomId, deviceId, liveUrl: canonicalUrl, state: 'bound_not_connected', ...protocol }
        })
      } catch (error) {
        if (['23505', '23514', '23503'].includes(error.code)) fail(409, '配对不可用：请确认设备已认证、直播间与设备未被绑定')
        throw error
      }
    },
    async unbind(request, { tenantId, roomId }) {
      tenantId = id(tenantId); roomId = id(roomId)
      await authorize(request, tenantId)
      return registry.withTenant(tenantId, async tx => {
        await requireRegistryAdmin(tx, request.auth.userId)
        await tx.query('SELECT id FROM rooms WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [tenantId, roomId])
        const removed = await tx.query('DELETE FROM room_device_pairs WHERE tenant_id=$1 AND room_id=$2 RETURNING device_id', [tenantId, roomId])
        if (!removed.rows.length) fail(404, '未找到此配对')
        await audit.recordWithinTenant(tx, { tenantId, eventType: pairEvent, actorUserId: request.auth.userId,
          targetId: roomId, outcome: 'success' })
        return { roomId, state: 'unbound', ...protocol }
      })
    },
    async challenge(connection, deviceId) {
      await wss(connection)
      deviceId = id(deviceId).toLowerCase()
      return registry.withTenant(null, async tx => {
        const device = await tx.query('SELECT id FROM device_identities WHERE id=$1 AND revoked_at IS NULL FOR UPDATE', [deviceId])
        if (!device.rows.length) fail(401, '设备身份无效')
        const challengeId = randomUUID(), nonce = randomBytes(32).toString('hex')
        await tx.query(`INSERT INTO device_authentication_challenges(device_id,challenge_id,nonce,expires_at)
          VALUES($1,$2,$3,now()+INTERVAL '60 seconds') ON CONFLICT(device_id) DO UPDATE
          SET challenge_id=EXCLUDED.challenge_id,nonce=EXCLUDED.nonce,expires_at=EXCLUDED.expires_at,created_at=now()`,
        [deviceId, challengeId, nonce])
        return { deviceId, challengeId, message: proofMessage(deviceId, challengeId, nonce), expiresInSeconds: 60 }
      })
    },
    async authenticate(connection, input) {
      await wss(connection)
      object(input, ['deviceId', 'challengeId', 'signature'], ['deviceId', 'challengeId', 'signature'])
      const deviceId = id(input.deviceId).toLowerCase(), challengeId = id(input.challengeId).toLowerCase()
      if (typeof input.signature !== 'string' || !/^[a-f0-9]{128}$/i.test(input.signature)) fail(401, '设备身份验证失败')
      const authenticated = await registry.withTenant(null, async tx => {
        const device = (await tx.query('SELECT public_key_pem FROM device_identities WHERE id=$1 AND revoked_at IS NULL FOR UPDATE', [deviceId])).rows[0]
        if (!device) return false
        // Delete first, and commit failed proofs too: every challenge is one-use.
        const challenge = (await tx.query(`DELETE FROM device_authentication_challenges WHERE device_id=$1 AND challenge_id=$2
          RETURNING nonce,expires_at > now() AS valid`, [deviceId, challengeId])).rows[0]
        if (!challenge?.valid || !verify(null, Buffer.from(proofMessage(deviceId, challengeId, challenge.nonce)), device.public_key_pem, Buffer.from(input.signature, 'hex'))) return false
        await tx.query('UPDATE device_identities SET authenticated_at=now() WHERE id=$1', [deviceId])
        return true
      })
      if (!authenticated) fail(401, '设备身份验证失败')
      // Authentication establishes identity only, never a tenant or room claim.
      return { deviceId, authenticated: true }
    },
  }
}
