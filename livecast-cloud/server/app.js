import { roomConfigurationStatus } from './delivery-config.js'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import rateLimit from '@fastify/rate-limit'
import fastifyStatic from '@fastify/static'
import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { installAuth } from './auth.js'
import { installAudit } from './audit/integration.js'
import { fail, id, liveUrl, object, text, choice } from './validation.js'
import { getProfiles, getAccountService, getSetService, requireSet as requireRoom, requireByokSet, PROFILE_KINDS, publicProfile, validateProfile } from './profiles.js'
import { registerAdmin } from './admin.js'
import { registerPrograms } from './programs.js'
import { registerBilling } from './billing.js'

const publicRoom = row => ({ id: row.id, name: row.name, liveUrl: row.live_url,
  byokEnabled: row.byok_enabled === true, createdAt: row.created_at, updatedAt: row.updated_at })
const publicPoint = row => ({ id: row.id, roomId: row.room_id, name: row.name, body: row.body,
  playMode: row.play_mode, audioAssetId: row.audio_asset_id ?? null, enabled: row.enabled, sort: row.sort, createdAt: row.created_at, updatedAt: row.updated_at })
const tenant = (app, request, callback) => app.database.withTenant(request.auth.tenantId, tx => callback(tx, request.auth.tenantId))
function trustedProxyOption(value) {
  if (value === false) return false
  const entries = typeof value === 'string' ? [value] : value
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 32) {
    throw new Error('trustedProxy must be false or an explicit IP/CIDR string or list; broad boolean/count trust is disabled')
  }
  return entries.map(entry => {
    if (typeof entry !== 'string' || entry.trim() !== entry) throw new Error('trustedProxy entries must be explicit IP/CIDR strings')
    const pieces = entry.split('/'), address = pieces[0], version = isIP(address)
    if (!version || address.includes('%') || pieces.length > 2) throw new Error('trustedProxy entries must be valid IP addresses or CIDRs')
    if (pieces.length === 2 && (!/^[1-9]\d*$/.test(pieces[1]) || Number(pieces[1]) > (version === 4 ? 32 : 128))) {
      throw new Error('trustedProxy CIDR prefix must be within 1–32 for IPv4 or 1–128 for IPv6; /0 trust is disabled')
    }
    return entry
  })
}
function pointInput(body, partial = false) {
  const fields = ['name', 'body', 'playMode', 'enabled', 'sort']
  object(body, fields, partial ? [] : ['name'])
  if (partial && !Object.keys(body).length) fail(400, '请提供要修改的字段')
  const value = {}
  if ('name' in body) value.name = text(body.name, '点位名称', 80)
  if ('body' in body) value.body = text(body.body, '播报原文', 50000, { empty: true })
  if ('playMode' in body) value.playMode = choice(body.playMode, ['tts', 'mp3'], '播放模式')
  if ('enabled' in body) {
    if (typeof body.enabled !== 'boolean') fail(400, '启用状态须为布尔值')
    value.enabled = body.enabled
  }
  if ('sort' in body) {
    if (!Number.isInteger(body.sort) || body.sort < 0 || body.sort > 10000) fail(400, '排序须为 0–10000 的整数')
    value.sort = body.sort
  }
  return value
}

/** extensionRoutes(app) registers additional authenticated API routes before ready(). */
export async function buildApp({ database, origin = 'http://127.0.0.1:4173', production = false,
  webRoot, extensionRoutes, registerRoutes, sessionTtlMs, trustedProxy = false, auditStore, billingEnabled = false } = {}) {
  if (!database) throw new Error('A database is required')
  const canonicalOrigin = new URL(origin).origin
  if (canonicalOrigin !== origin || (production && !origin.startsWith('https://'))) throw new Error('Configure an exact public origin; production requires HTTPS')
  const app = Fastify({ logger: false, bodyLimit: 128 * 1024, trustProxy: trustedProxyOption(trustedProxy),
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } })
  app.decorate('database', database)
  // Deployment-level switches. The reference server keeps the issued-device UI;
  // a site that drives old robots over a direct WS link turns it off.
  app.decorate('features', Object.freeze({
    robotIssuance: process.env.ROBOT_ISSUANCE_UI !== 'off',
  }))
  app.decorate('requireAuth', async request => { if (!request.auth) fail(401, '请先登录') })
  await app.register(cookie)
  await app.register(rateLimit, { global: true, max: 300, timeWindow: '1 minute' })
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff')
      .header('X-Frame-Options', 'DENY')
      .header('Referrer-Policy', 'no-referrer')
      .header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
      .header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'")
    if (production) reply.header('Strict-Transport-Security', 'max-age=31536000')
    return payload
  })
  app.setErrorHandler((error, _request, reply) => {
    if (['AUDIT_CAPACITY', 'AUDIT_ARCHIVE_UNAVAILABLE'].includes(error.code)) {
      return reply.code(503).send({ error: '审计存储暂时不可用，请联系管理员后重试' })
    }
    if (error.code === 'AUDIT_ACCESS_DENIED') return reply.code(403).send({ error: '无权查询此工作区审计' })
    const status = error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500
    reply.code(status).send({ error: status === 500 ? '服务暂时不可用，请稍后重试' : error.message })
  })
  app.get('/healthz', async () => ({ ok: true, service: 'livecast-cloud', protocolVersion: 1 }))
  await installAudit(app, { auditStore })
  await installAuth(app, { origin, production, sessionTtlMs })

  app.get('/api/v1/bootstrap', async request => tenant(app, request, async (tx, tenantId) => ({
    user: request.auth.user,
    rooms: (await tx.query(`SELECT r.*,coalesce(s.byok_enabled,false) AS byok_enabled FROM rooms r
      LEFT JOIN account_service_access s ON s.tenant_id=r.tenant_id
      WHERE r.tenant_id=$1 ORDER BY r.created_at,r.id`, [tenantId])).rows.map(publicRoom),
    devices: [],
    capabilities: { gateway: (app.robotRuntime?.hasNative ? await app.robotRuntime.hasNative(tx, tenantId) : app.robotRuntime?.capabilities.gateway) === true,
      collector: app.barrageRuntime?.enabled === true, emailRecovery: false },
  })))
  app.get('/api/v1/rooms', async request => tenant(app, request, async (tx, tenantId) => ({
    rooms: (await tx.query(`SELECT r.*,coalesce(s.byok_enabled,false) AS byok_enabled FROM rooms r
      LEFT JOIN account_service_access s ON s.tenant_id=r.tenant_id
      WHERE r.tenant_id=$1 ORDER BY r.created_at,r.id`, [tenantId])).rows.map(publicRoom),
  })))
  app.post('/api/v1/rooms', async (request, reply) => {
    object(request.body, ['name', 'liveUrl'], ['name'])
    const name = text(request.body.name, '直播间名称', 80), url = liveUrl(request.body.liveUrl)
    const room = await tenant(app, request, async (tx, tenantId) => {
      await tx.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [tenantId])
      const count = await tx.query('SELECT count(*)::int AS count FROM rooms WHERE tenant_id=$1', [tenantId])
      if (count.rows[0].count >= 50) fail(409, '工作区最多可创建 50 个直播间')
      const created = (await tx.query('INSERT INTO rooms(id,tenant_id,name,live_url) VALUES($1,$2,$3,$4) RETURNING *',
        [randomUUID(), tenantId, name, url])).rows[0]
      const service = await getAccountService(tx, tenantId)
      return publicRoom({ ...created, byok_enabled: service.byokEnabled })
    })
    return reply.code(201).send({ room })
  })
  app.patch('/api/v1/rooms/:id', async request => {
    object(request.body, ['name', 'liveUrl'])
    if (!Object.keys(request.body).length) fail(400, '请提供要修改的字段')
    const name = 'name' in request.body ? text(request.body.name, '直播间名称', 80) : null
    const url = 'liveUrl' in request.body ? liveUrl(request.body.liveUrl) : null
    return tenant(app, request, async (tx, tenantId) => {
      const room = await requireRoom(tx, tenantId, request.params.id, { lock: true })
      request.roomLiveUrlChanged = url !== null && url !== room.live_url
      const result = await tx.query('UPDATE rooms SET name=$1,live_url=$2,updated_at=now() WHERE tenant_id=$3 AND id=$4 RETURNING *',
        [name ?? room.name, url ?? room.live_url, tenantId, room.id])
      const service = await getSetService(tx, tenantId, room.id)
      return { room: publicRoom({ ...result.rows[0], byok_enabled: service.byokEnabled }) }
    })
  })
  app.delete('/api/v1/rooms/:id', async request => tenant(app, request, async (tx, tenantId) => {
    const room = await requireRoom(tx, tenantId, request.params.id)
    await tx.query('DELETE FROM rooms WHERE tenant_id=$1 AND id=$2', [tenantId, room.id])
    return { ok: true }
  }))
  app.get('/api/v1/rooms/:roomId/points', async request => tenant(app, request, async (tx, tenantId) => {
    const room = await requireRoom(tx, tenantId, request.params.roomId)
    return { points: (await tx.query('SELECT * FROM points WHERE tenant_id=$1 AND room_id=$2 ORDER BY sort,created_at,id', [tenantId, room.id])).rows.map(publicPoint) }
  }))
  app.post('/api/v1/rooms/:roomId/points', async (request, reply) => {
    const input = { body: '', playMode: 'tts', enabled: true, sort: 0, ...pointInput(request.body) }
    const point = await tenant(app, request, async (tx, tenantId) => {
      const room = await requireRoom(tx, tenantId, request.params.roomId, { lock: true })
      const count = await tx.query('SELECT count(*)::int AS count FROM points WHERE tenant_id=$1 AND room_id=$2', [tenantId, room.id])
      if (count.rows[0].count >= 12) fail(409, '当前设备版本每个直播间最多支持 12 个点位')
      return publicPoint((await tx.query(`INSERT INTO points(id,tenant_id,room_id,name,body,play_mode,enabled,sort)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [randomUUID(), tenantId, room.id, input.name, input.body, input.playMode, input.enabled, input.sort])).rows[0])
    })
    return reply.code(201).send({ point })
  })
  app.patch('/api/v1/rooms/:roomId/points/:id', async request => {
    const input = pointInput(request.body, true)
    return tenant(app, request, async (tx, tenantId) => {
      const room = await requireRoom(tx, tenantId, request.params.roomId)
      const found = await tx.query('SELECT * FROM points WHERE tenant_id=$1 AND room_id=$2 AND id=$3', [tenantId, room.id, id(request.params.id)])
      if (!found.rows.length) fail(404, '未找到此点位')
      const value = { ...publicPoint(found.rows[0]), ...input }
      return { point: publicPoint((await tx.query(`UPDATE points SET name=$1,body=$2,play_mode=$3,enabled=$4,sort=$5,updated_at=now()
        WHERE tenant_id=$6 AND room_id=$7 AND id=$8 RETURNING *`,
      [value.name, value.body, value.playMode, value.enabled, value.sort, tenantId, room.id, value.id])).rows[0]) }
    })
  })
  app.delete('/api/v1/rooms/:roomId/points/:id', async request => tenant(app, request, async (tx, tenantId) => {
    const room = await requireRoom(tx, tenantId, request.params.roomId)
    const removed = await tx.query('DELETE FROM points WHERE tenant_id=$1 AND room_id=$2 AND id=$3 RETURNING id', [tenantId, room.id, id(request.params.id)])
    if (!removed.rows.length) fail(404, '未找到此点位')
    return { ok: true }
  }))
  const retiredProfiles = () => fail(410, '全局语音设置已停用，请进入具体组合管理设置')
  app.get('/api/v1/profiles', retiredProfiles)
  app.put('/api/v1/profiles/:kind', retiredProfiles)
  app.get('/api/v1/rooms/:roomId/service', async request => tenant(app, request, async (tx, tenantId) => ({
    ...await getSetService(tx, tenantId, request.params.roomId),
    configured: (await roomConfigurationStatus(tx,tenantId,request.params.roomId)).configured,
  })))
  app.get('/api/v1/rooms/:roomId/profiles', async request => tenant(app, request, async (tx, tenantId) => ({
    profiles: await getProfiles(tx, tenantId, request.params.roomId),
  })))
  app.put('/api/v1/rooms/:roomId/profiles/:kind', async request => tenant(app,request,async(tx,tenantId)=>{
    await requireRoom(tx,tenantId,request.params.roomId)
    fail(410,'旧配置写入接口已停用，请使用房间 configuration 接口并验证当前密码')
  }))
  await registerAdmin(app)
  await registerPrograms(app)
  await registerBilling(app, { enforcePlayback: billingEnabled })
  if (extensionRoutes) await extensionRoutes(app)
  if (registerRoutes) await registerRoutes(app)
  if (webRoot) {
    await app.register(fastifyStatic, { root: webRoot, prefix: '/', dotfiles: 'deny' })
    app.setNotFoundHandler((request, reply) => {
      if (request.method === 'GET' && !request.url.startsWith('/api/') && !request.url.includes('.')) return reply.sendFile('index.html')
      return reply.code(404).send({ error: '未找到此页面或接口' })
    })
  }
  return app
}
