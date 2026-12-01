import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { requirePlatformAdmin } from './admin.js'
import { requireSet } from './profiles.js'
import { choice, fail, id, object, text } from './validation.js'

const ACTIONS = ['start', 'pause', 'resume', 'stop', 'skip']
const ACTIVE_STATES = "('running','paused','unknown')"
const POINT_CONTENT = ['name', 'body', 'playMode', 'audioAssetIds']
const POINT_REFERENCES = ['robotId', 'mapName', 'pathName', 'goalId', 'goalObject']
const noStore = async (_request, reply) => { reply.header('Cache-Control', 'private, no-store') }

/** The row is already committed, so a sync failure must not surface as a 500.
 * Report it instead; the URL stays saved and applies on the next sync/restart. */
async function applyRuntime(app) {
  try { await app.directLegacyRuntime?.sync?.(); return true } catch { return false }
}

function integer(value, label, minimum, maximum) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) fail(400, `${label}无效`)
  return value
}

function deviceId(value) {
  const result = text(value, '设备 ID', 12)
  if (!/^[0-9A-F]{12}$/.test(result)) fail(400, '设备 ID 无效')
  return result
}

function directWsUrl(value) {
  const result = text(value, '机器人 WS 地址', 2048)
  let parsed
  try { parsed = new URL(result) } catch { fail(400, '机器人 WS 地址无效') }
  if (!['ws:', 'wss:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) {
    fail(400, '只能填写不含账号密码的 ws:// 或 wss:// 地址')
  }
  return parsed.href
}

async function ensureDirectRobot(tx, tenantId, roomId, actorUserId) {
  const existing = (await tx.query(`SELECT id,device_id FROM legacy_tour_robots
    WHERE tenant_id=$1 AND room_id=$2 ORDER BY created_at,id LIMIT 1`, [tenantId, roomId])).rows[0]
  if (existing) return existing
  const bound = (await tx.query(`SELECT device_id FROM robot_room_bindings
    WHERE tenant_id=$1 AND room_id=$2`, [tenantId, roomId])).rows[0]
  let boundDeviceId = bound?.device_id
  if (!boundDeviceId) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = randomBytes(6).toString('hex').toUpperCase()
      const tokenHash = createHash('sha256').update(randomBytes(32)).digest('hex')
      const inserted = await tx.query(`INSERT INTO issued_robot_devices(id,tenant_id,device_id,name,token_hash,issued_by)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (device_id) DO NOTHING RETURNING device_id`,
      [randomUUID(), tenantId, candidate, '旧机器人直连', tokenHash, actorUserId])
      if (inserted.rows.length) { boundDeviceId = candidate; break }
    }
    if (!boundDeviceId) fail(409, '无法生成旧机器人编号，请重试')
    await tx.query(`INSERT INTO robot_room_bindings(tenant_id,room_id,device_id) VALUES($1,$2,$3)
      ON CONFLICT (tenant_id,room_id) DO UPDATE SET device_id=EXCLUDED.device_id,
        bound_at=now() WHERE robot_room_bindings.device_id IS DISTINCT FROM EXCLUDED.device_id`,
    [tenantId, roomId, boundDeviceId])
  }
  const inserted = await tx.query(`INSERT INTO legacy_tour_robots(id,tenant_id,room_id,device_id)
    VALUES($1,$2,$3,$4) ON CONFLICT (tenant_id,room_id,device_id) DO NOTHING RETURNING id,device_id`,
  [randomUUID(), tenantId, roomId, boundDeviceId])
  if (inserted.rows.length) return inserted.rows[0]
  return (await tx.query(`SELECT id,device_id FROM legacy_tour_robots
    WHERE tenant_id=$1 AND room_id=$2 AND device_id=$3`, [tenantId, roomId, boundDeviceId])).rows[0]
}

function idList(value, label, maximum, { unique = false } = {}) {
  if (!Array.isArray(value) || value.length > maximum) fail(400, `${label}数量无效`)
  const values = value.map(id)
  if (unique && new Set(values).size !== values.length) fail(400, `${label}不能重复`)
  return values
}

function pointInput(body, { admin = false, create = false } = {}) {
  const allowed = admin ? [...POINT_CONTENT, ...POINT_REFERENCES] : POINT_CONTENT
  const required = create ? ['robotId', 'mapName', 'pathName', 'goalId', 'name'] : []
  object(body, allowed, required)
  if (!create && !Object.keys(body).length) fail(400, '请提供要修改的字段')
  const value = {}
  if ('name' in body) value.name = text(body.name, '点位名称', 80)
  if ('body' in body) value.body = text(body.body, '播报原文', 50000, { empty: true })
  if ('playMode' in body) value.playMode = choice(body.playMode, ['tts', 'mp3'], '播放模式')
  if ('audioAssetIds' in body) value.audioAssetIds = idList(body.audioAssetIds, '音频资产', 20, { unique: true })
  if ('robotId' in body) value.robotId = id(body.robotId)
  if ('mapName' in body) value.mapName = text(body.mapName, '地图名称', 120)
  if ('pathName' in body) value.pathName = text(body.pathName, '路径名称', 120)
  if ('goalId' in body) value.goalId = text(body.goalId, '目标 ID', 80)
  if ('goalObject' in body) value.goalObject = text(body.goalObject ?? '', '目标对象', 120, { empty: true })
  return value
}

function routeInput(body, { update = false } = {}) {
  const allowed = ['name', 'repeatCount', 'pointIds', ...(update ? ['version'] : ['robotId'])]
  const required = update ? ['name', 'repeatCount', 'pointIds', 'version'] : ['robotId', 'name', 'pointIds']
  object(body, allowed, required)
  const value = {
    name: text(body.name, '路线名称', 80),
    repeatCount: integer(body.repeatCount ?? 1, '循环次数', 1, 100),
    pointIds: idList(body.pointIds, '路线点位', 100),
  }
  if (update) value.version = integer(body.version, '路线版本', 0, 1000000000)
  else value.robotId = id(body.robotId)
  return value
}

function publicPoint(row, audioAssetIds = []) {
  return {
    id: row.id,
    robotId: row.robot_id,
    deviceId: row.device_id,
    mapName: row.map_name,
    pathName: row.path_name,
    goalId: row.goal_id,
    goalObject: row.goal_object || null,
    name: row.name,
    body: row.body,
    playMode: row.play_mode,
    audioAssetIds,
    verified: row.verified,
    verifiedAt: row.verified_at,
    sourceHash: row.source_hash,
  }
}

function publicRoute(row, pointIds = []) {
  return {
    id: row.id,
    robotId: row.robot_id,
    name: row.name,
    status: row.status,
    version: row.version,
    repeatCount: row.repeat_count,
    pointIds,
    updatedAt: row.updated_at,
  }
}

function publicRun(row) {
  if (!row) return null
  return {
    id: row.id,
    robotId: row.robot_id,
    routeId: row.route_id,
    version: row.route_version,
    status: row.state,
    phase: row.phase,
    currentPointId: row.current_point_id,
    completionBasis: row.completion_basis,
    lastError: row.last_error,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    endedAt: row.ended_at,
  }
}

async function readPoint(tx, tenantId, roomId, pointId) {
  const point = (await tx.query(`SELECT p.*,r.device_id FROM legacy_tour_points p
    JOIN legacy_tour_robots r ON r.tenant_id=p.tenant_id AND r.room_id=p.room_id AND r.id=p.robot_id
    WHERE p.tenant_id=$1 AND p.room_id=$2 AND p.id=$3`, [tenantId, roomId, pointId])).rows[0]
  if (!point) fail(404, '未找到此巡游点位')
  const audio = await tx.query(`SELECT asset_id FROM legacy_tour_point_audio
    WHERE tenant_id=$1 AND room_id=$2 AND robot_id=$3 AND point_id=$4 ORDER BY position`,
  [tenantId, roomId, point.robot_id, pointId])
  return publicPoint(point, audio.rows.map(row => row.asset_id))
}

async function readRoute(tx, tenantId, roomId, routeId) {
  const route = (await tx.query(`SELECT * FROM legacy_tour_routes
    WHERE tenant_id=$1 AND room_id=$2 AND id=$3`, [tenantId, roomId, routeId])).rows[0]
  if (!route) fail(404, '未找到此巡游路线')
  const items = await tx.query(`SELECT point_id FROM legacy_tour_route_items
    WHERE tenant_id=$1 AND room_id=$2 AND robot_id=$3 AND route_id=$4 ORDER BY position`,
  [tenantId, roomId, route.robot_id, routeId])
  return publicRoute(route, items.rows.map(row => row.point_id))
}

async function requireRobot(tx, tenantId, roomId, robotId) {
  const robot = (await tx.query(`SELECT * FROM legacy_tour_robots
    WHERE tenant_id=$1 AND room_id=$2 AND id=$3`, [tenantId, roomId, robotId])).rows[0]
  if (!robot) fail(404, '未找到此老机器')
  return robot
}

async function replacePointAudio(tx, tenantId, roomId, robotId, pointId, assetIds) {
  if (assetIds.length) {
    const assets = await tx.query(`SELECT asset_id FROM room_audio_assets
      WHERE tenant_id=$1 AND room_id=$2 AND asset_id=ANY($3::uuid[])`, [tenantId, roomId, assetIds])
    if (assets.rows.length !== assetIds.length) fail(400, '音频资产必须属于当前直播间')
  }
  await tx.query(`DELETE FROM legacy_tour_point_audio
    WHERE tenant_id=$1 AND room_id=$2 AND robot_id=$3 AND point_id=$4`, [tenantId, roomId, robotId, pointId])
  for (const [position, assetId] of assetIds.entries()) {
    await tx.query(`INSERT INTO legacy_tour_point_audio(tenant_id,room_id,robot_id,point_id,asset_id,position)
      VALUES($1,$2,$3,$4,$5,$6)`, [tenantId, roomId, robotId, pointId, assetId, position])
  }
}

async function replaceRouteItems(tx, tenantId, roomId, robotId, routeId, pointIds) {
  const uniqueIds = [...new Set(pointIds)]
  if (uniqueIds.length) {
    const points = await tx.query(`SELECT id FROM legacy_tour_points
      WHERE tenant_id=$1 AND room_id=$2 AND robot_id=$3 AND id=ANY($4::uuid[])`,
    [tenantId, roomId, robotId, uniqueIds])
    if (points.rows.length !== uniqueIds.length) fail(400, '所有点位必须属于当前房间和同一台机器')
  }
  await tx.query(`DELETE FROM legacy_tour_route_items
    WHERE tenant_id=$1 AND room_id=$2 AND robot_id=$3 AND route_id=$4`, [tenantId, roomId, robotId, routeId])
  for (const [position, pointId] of pointIds.entries()) {
    await tx.query(`INSERT INTO legacy_tour_route_items(tenant_id,room_id,robot_id,route_id,point_id,position)
      VALUES($1,$2,$3,$4,$5,$6)`, [tenantId, roomId, robotId, routeId, pointId, position])
  }
}

async function requireNoActiveRoute(tx, tenantId, roomId, routeId) {
  const active = await tx.query(`SELECT id FROM legacy_tour_runs
    WHERE tenant_id=$1 AND room_id=$2 AND route_id=$3 AND state IN ${ACTIVE_STATES} LIMIT 1`,
  [tenantId, roomId, routeId])
  if (active.rows.length) fail(409, '请先停止此路线的运行记录')
}

async function validateRoutePoints(tx, tenantId, roomId, robotId, routeId) {
  const points = (await tx.query(`SELECT p.id,p.verified,p.body,p.play_mode,p.goal_id,
    EXISTS(SELECT 1 FROM legacy_tour_point_audio a WHERE a.tenant_id=p.tenant_id
      AND a.room_id=p.room_id AND a.robot_id=p.robot_id AND a.point_id=p.id) AS has_audio
    FROM legacy_tour_route_items i JOIN legacy_tour_points p
      ON p.tenant_id=i.tenant_id AND p.room_id=i.room_id AND p.robot_id=i.robot_id AND p.id=i.point_id
    WHERE i.tenant_id=$1 AND i.room_id=$2 AND i.robot_id=$3 AND i.route_id=$4 ORDER BY i.position`,
  [tenantId, roomId, robotId, routeId])).rows
  if (!points.length) fail(409, '空路线不能启动或发布')
  if (points.some(point => !point.verified)) fail(409, '所有点位都必须先由平台管理员核验')
  if (points.some(point => point.play_mode === 'tts' && !point.body.trim())) fail(409, 'TTS 点位的播报原文不能为空')
  if (points.some(point => point.play_mode === 'mp3' && !point.has_audio)) fail(409, 'MP3 点位至少需要一个音频资产')
  if (points.some(point => !/^\d{1,10}$/.test(point.goal_id) || Number(point.goal_id) < 1 || Number(point.goal_id) > 2147483647)) {
    fail(409, '点位目标 ID 必须是有效的正整数')
  }
  return points
}

/** Register legacy tour APIs. Runtime methods receive one context object and are never retried. */
export async function registerLegacyTours(app, { runtime = null } = {}) {
  async function isAdmin(userId) {
    const { rows } = await app.database.query('SELECT public.livecast_platform_admin_check($1,false) AS allowed', [userId])
    return rows[0]?.allowed === true
  }

  function registerScope({ path, admin = false }) {
    async function scope(request, callback, { adminOnly = false, lockRoom = false } = {}) {
      if (admin || adminOnly) await requirePlatformAdmin(app.database, request.auth.userId)
      const tenantId = admin ? id(request.params.tenantId) : request.auth.tenantId
      const roomId = id(request.params.roomId)
      return app.database.withTenant(tenantId, async tx => {
        if (admin || adminOnly) await requirePlatformAdmin(tx, request.auth.userId)
        await requireSet(tx, tenantId, roomId, { lock: lockRoom })
        return callback(tx, tenantId, roomId)
      })
    }

    app.get(path, { onRequest: noStore }, request => scope(request, async (tx, tenantId, roomId) => {
      const robots = (await tx.query(`SELECT r.id,r.device_id,r.ws_url,d.name FROM legacy_tour_robots r
        JOIN issued_robot_devices d ON d.tenant_id=r.tenant_id AND d.device_id=r.device_id
        WHERE r.tenant_id=$1 AND r.room_id=$2 ORDER BY r.created_at,r.id`, [tenantId, roomId])).rows
      const points = (await tx.query(`SELECT p.*,r.device_id FROM legacy_tour_points p
        JOIN legacy_tour_robots r ON r.tenant_id=p.tenant_id AND r.room_id=p.room_id AND r.id=p.robot_id
        WHERE p.tenant_id=$1 AND p.room_id=$2 ORDER BY p.created_at,p.id LIMIT 500`, [tenantId, roomId])).rows
      const pointAudio = (await tx.query(`SELECT point_id,asset_id,position FROM legacy_tour_point_audio
        WHERE tenant_id=$1 AND room_id=$2 ORDER BY point_id,position`, [tenantId, roomId])).rows
      const audioByPoint = new Map()
      for (const row of pointAudio) {
        if (!audioByPoint.has(row.point_id)) audioByPoint.set(row.point_id, [])
        audioByPoint.get(row.point_id).push(row.asset_id)
      }
      const routeRows = (await tx.query(`SELECT * FROM legacy_tour_routes
        WHERE tenant_id=$1 AND room_id=$2 ORDER BY created_at,id LIMIT 100`, [tenantId, roomId])).rows
      const routeItems = (await tx.query(`SELECT route_id,point_id,position FROM legacy_tour_route_items
        WHERE tenant_id=$1 AND room_id=$2 ORDER BY route_id,position`, [tenantId, roomId])).rows
      const itemsByRoute = new Map()
      for (const row of routeItems) {
        if (!itemsByRoute.has(row.route_id)) itemsByRoute.set(row.route_id, [])
        itemsByRoute.get(row.route_id).push(row.point_id)
      }
      const activeRun = (await tx.query(`SELECT * FROM legacy_tour_runs
        WHERE tenant_id=$1 AND room_id=$2 AND state IN ('running','paused','unknown')
        ORDER BY updated_at DESC,id DESC LIMIT 1`, [tenantId, roomId])).rows[0]
      const online = async robot => {
        const context = { tenantId, roomId, robotId: robot.id, deviceId: robot.device_id }
        if (typeof runtime?.isOnline === 'function') return (await runtime.isOnline(context)) === true
        if (typeof runtime?.online === 'function') return (await runtime.online(context)) === true
        return null
      }
      return {
        robots: await Promise.all(robots.map(async robot => ({
          id: robot.id, deviceId: robot.device_id, name: robot.name, online: await online(robot),
          ...(admin ? { wsConfigured: !!robot.ws_url, wsUrl: robot.ws_url || '' } : {}),
        }))),
        points: points.map(point => publicPoint(point, audioByPoint.get(point.id) || [])),
        routes: routeRows.map(route => publicRoute(route, itemsByRoute.get(route.id) || [])),
        activeRun: publicRun(activeRun),
      }
    }))

    app.post(`${path}/robots`, { onRequest: noStore }, async (request, reply) => {
      object(request.body, ['deviceId'], ['deviceId'])
      const boardId = deviceId(request.body.deviceId)
      const robot = await scope(request, async (tx, tenantId, roomId) => {
        const count = await tx.query('SELECT count(*)::int AS count FROM legacy_tour_robots WHERE tenant_id=$1 AND room_id=$2', [tenantId, roomId])
        // One room drives one robot: 定点, 巡游 and 弹幕 share a single link, so a
        // second robot in the same room would have no unambiguous audio target.
        if (count.rows[0].count >= 1) fail(409, '每间直播间只连接一台机器人')
        const found = await tx.query(`SELECT d.id FROM issued_robot_devices d
          JOIN robot_room_bindings b ON b.tenant_id=d.tenant_id AND b.device_id=d.device_id
          WHERE d.tenant_id=$1 AND d.device_id=$2 AND b.room_id=$3`, [tenantId, boardId, roomId])
        if (!found.rows.length) fail(404, '设备未绑定到当前直播间')
        const inserted = await tx.query(`INSERT INTO legacy_tour_robots(id,tenant_id,room_id,device_id)
          VALUES($1,$2,$3,$4) ON CONFLICT (tenant_id,room_id,device_id) DO NOTHING
          RETURNING id,device_id`, [randomUUID(), tenantId, roomId, boardId])
        if (inserted.rows.length) return inserted.rows[0]
        return (await tx.query(`SELECT id,device_id FROM legacy_tour_robots
          WHERE tenant_id=$1 AND room_id=$2 AND device_id=$3`, [tenantId, roomId, boardId])).rows[0]
      }, { adminOnly: true, lockRoom: true })
      return reply.code(201).send({ robot: { id: robot.id, deviceId: robot.device_id } })
    })

    // Room-level robot link. It is the single transport that 定点, 巡游 and 弹幕
    // all speak through, so it is deliberately not nested under any one of them.
    // Any scoped user may read the health; only a platform admin sees the URL.
    app.get(`${path}/robot-link`, { onRequest: noStore }, request => scope(request, async (tx, tenantId, roomId) => {
      const robot = (await tx.query(`SELECT id,device_id,ws_url FROM legacy_tour_robots
        WHERE tenant_id=$1 AND room_id=$2 ORDER BY created_at,id LIMIT 1`, [tenantId, roomId])).rows[0]
      const context = robot ? { tenantId, roomId, deviceId: robot.device_id } : null
      const status = context ? app.directLegacyRuntime?.connectionStatus?.(context) : null
      return {
        ...(admin ? { url: robot?.ws_url || '' } : {}),
        configured: !!robot?.ws_url,
        online: status?.online === true,
        heartbeatFresh: status?.heartbeatFresh === true,
        state: status?.state || 'UNKNOWN',
        mapName: status?.mapName || null,
        mapStatus: status?.mapStatus || null,
        battery: status?.battery ?? null,
        pathName: status?.pathName || null,
        goalId: status?.goalId ?? null,
        goalStatus: status?.goalStatus || null,
        objectStatus: status?.objectStatus || null,
        heartbeatAgeMs: status?.heartbeatAgeMs ?? null,
      }
    }))

    if (admin) {
      app.post(`${path}/robot-link/test`, { onRequest: noStore }, async request => {
        // Read the target in a short transaction, wait outside it, then audit in
        // another short transaction. Never pin a database connection for the
        // whole heartbeat window.
        const target = await scope(request, async (tx, tenantId, roomId) => {
          const robot = (await tx.query(`SELECT device_id,ws_url FROM legacy_tour_robots
            WHERE tenant_id=$1 AND room_id=$2 ORDER BY created_at,id LIMIT 1`, [tenantId, roomId])).rows[0]
          return { tenantId, roomId, deviceId: robot?.device_id, wsUrl: robot?.ws_url || '' }
        }, { adminOnly: true })
        if (!target.wsUrl) fail(409, '请先保存 WS 地址')
        if (!app.directLegacyRuntime?.waitForConnection) fail(503, '机器人连接运行时不可用')
        const result = { ...(await app.directLegacyRuntime.waitForConnection({ tenantId: target.tenantId,
          roomId: target.roomId, deviceId: target.deviceId })), urlConfigured: true }
        await scope(request, async (tx, tenantId) => {
          await app.audit?.recordWithinTenant?.(tx, { tenantId, actorUserId: request.auth.userId,
            targetId: target.roomId, eventType: 'admin.function_test_run', outcome: result.ok ? 'success' : 'failure' })
        }, { adminOnly: true })
        return result
      })

      app.put(`${path}/robot-link`, { onRequest: noStore }, async request => {
        object(request.body, ['url'], ['url'])
        const url = directWsUrl(request.body.url)
        const robot = await scope(request, async (tx, tenantId, roomId) => {
          const target = await ensureDirectRobot(tx, tenantId, roomId, request.auth.userId)
          await tx.query('UPDATE legacy_tour_robots SET ws_url=$1 WHERE tenant_id=$2 AND room_id=$3 AND id=$4',
            [url, tenantId, roomId, target.id])
          await app.audit?.recordWithinTenant?.(tx, { tenantId, actorUserId: request.auth.userId,
            targetId: roomId, eventType: 'admin.device_binding_changed', outcome: 'success' })
          return target
        }, { adminOnly: true, lockRoom: true })
        const synced = await applyRuntime(app)
        return { robot: { id: robot.id, deviceId: robot.device_id, wsUrl: url, wsConfigured: true }, synced }
      })

      app.delete(`${path}/robot-link`, { onRequest: noStore }, async request => {
        await scope(request, async (tx, tenantId, roomId) => {
          await tx.query('UPDATE legacy_tour_robots SET ws_url=NULL WHERE tenant_id=$1 AND room_id=$2',
            [tenantId, roomId])
          await app.audit?.recordWithinTenant?.(tx, { tenantId, actorUserId: request.auth.userId,
            targetId: roomId, eventType: 'admin.device_binding_changed', outcome: 'success' })
        }, { adminOnly: true, lockRoom: true })
        return { ok: true, synced: await applyRuntime(app) }
      })
    }

    app.post(`${path}/points`, { onRequest: noStore }, async (request, reply) => {
      const input = pointInput(request.body, { admin: true, create: true })
      const point = await scope(request, async (tx, tenantId, roomId) => {
        await requireRobot(tx, tenantId, roomId, input.robotId)
        const count = await tx.query('SELECT count(*)::int AS count FROM legacy_tour_points WHERE tenant_id=$1 AND room_id=$2', [tenantId, roomId])
        if (count.rows[0].count >= 500) fail(409, '每个直播间最多保存 500 个巡游点位')
        const pointId = randomUUID()
        const value = {
          body: '', playMode: 'tts', goalObject: '', audioAssetIds: [], ...input,
        }
        await tx.query(`INSERT INTO legacy_tour_points(
          id,tenant_id,room_id,robot_id,map_name,path_name,goal_id,goal_object,name,body,play_mode)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [pointId, tenantId, roomId, value.robotId, value.mapName, value.pathName, value.goalId,
          value.goalObject, value.name, value.body, value.playMode])
        await replacePointAudio(tx, tenantId, roomId, value.robotId, pointId, value.audioAssetIds)
        return readPoint(tx, tenantId, roomId, pointId)
      }, { adminOnly: true, lockRoom: true })
      return reply.code(201).send({ point })
    })

    app.patch(`${path}/points/:id`, { onRequest: noStore }, async request => {
      const administrator = admin || await isAdmin(request.auth.userId)
      const input = pointInput(request.body, { admin: administrator })
      return scope(request, async (tx, tenantId, roomId) => {
        if (administrator) await requirePlatformAdmin(tx, request.auth.userId)
        const pointId = id(request.params.id)
        const previous = (await tx.query(`SELECT * FROM legacy_tour_points
          WHERE tenant_id=$1 AND room_id=$2 AND id=$3 FOR UPDATE`, [tenantId, roomId, pointId])).rows[0]
        if (!previous) fail(404, '未找到此巡游点位')
        const activeUse = await tx.query(`SELECT run.id FROM legacy_tour_runs run
          JOIN legacy_tour_route_items item ON item.tenant_id=run.tenant_id AND item.room_id=run.room_id
            AND item.robot_id=run.robot_id AND item.route_id=run.route_id
          WHERE run.tenant_id=$1 AND run.room_id=$2 AND run.state IN ${ACTIVE_STATES} AND item.point_id=$3 LIMIT 1`,
        [tenantId, roomId, pointId])
        if (activeUse.rows.length) fail(409, '此点位正被运行中的路线使用，请先停止')
        await tx.query(`UPDATE legacy_tour_routes AS route SET status='draft',updated_at=now()
          WHERE route.tenant_id=$1 AND route.room_id=$2 AND route.status='published'
            AND EXISTS(SELECT 1 FROM legacy_tour_route_items item WHERE item.tenant_id=route.tenant_id
              AND item.room_id=route.room_id AND item.robot_id=route.robot_id AND item.route_id=route.id AND item.point_id=$3)`,
        [tenantId, roomId, pointId])
        const robotId = input.robotId ?? previous.robot_id
        let previousAudioIds = []
        if (robotId !== previous.robot_id) {
          await requireRobot(tx, tenantId, roomId, robotId)
          const used = await tx.query(`SELECT route_id FROM legacy_tour_route_items
            WHERE tenant_id=$1 AND room_id=$2 AND robot_id=$3 AND point_id=$4 LIMIT 1`,
          [tenantId, roomId, previous.robot_id, pointId])
          if (used.rows.length) fail(409, '请先从此机器的路线中移除该点位')
          previousAudioIds = (await tx.query(`SELECT asset_id FROM legacy_tour_point_audio
            WHERE tenant_id=$1 AND room_id=$2 AND robot_id=$3 AND point_id=$4 ORDER BY position`,
          [tenantId, roomId, previous.robot_id, pointId])).rows.map(row => row.asset_id)
          await tx.query(`DELETE FROM legacy_tour_point_audio
            WHERE tenant_id=$1 AND room_id=$2 AND robot_id=$3 AND point_id=$4`, [tenantId, roomId, previous.robot_id, pointId])
        }
        const value = {
          robotId,
          mapName: input.mapName ?? previous.map_name,
          pathName: input.pathName ?? previous.path_name,
          goalId: input.goalId ?? previous.goal_id,
          goalObject: input.goalObject ?? previous.goal_object,
          name: input.name ?? previous.name,
          body: input.body ?? previous.body,
          playMode: input.playMode ?? previous.play_mode,
        }
        await tx.query(`UPDATE legacy_tour_points SET robot_id=$1,map_name=$2,path_name=$3,goal_id=$4,
          goal_object=$5,name=$6,body=$7,play_mode=$8,verified=false,verified_at=NULL,verified_by=NULL,updated_at=now()
          WHERE tenant_id=$9 AND room_id=$10 AND id=$11`,
        [value.robotId, value.mapName, value.pathName, value.goalId, value.goalObject, value.name,
          value.body, value.playMode, tenantId, roomId, pointId])
        if (input.audioAssetIds || robotId !== previous.robot_id) {
          await replacePointAudio(tx, tenantId, roomId, robotId, pointId, input.audioAssetIds ?? previousAudioIds)
        }
        return { point: await readPoint(tx, tenantId, roomId, pointId) }
      }, { lockRoom: true })
    })

    app.post(`${path}/points/:id/verify`, { onRequest: noStore }, async request => {
      object(request.body, ['verified'], ['verified'])
      if (request.body.verified !== true) fail(400, '核验结果必须为 true')
      return scope(request, async (tx, tenantId, roomId) => {
        const result = await tx.query(`UPDATE legacy_tour_points SET verified=true,verified_at=now(),verified_by=$1,updated_at=now()
          WHERE tenant_id=$2 AND room_id=$3 AND id=$4 RETURNING id`,
        [request.auth.userId, tenantId, roomId, id(request.params.id)])
        if (!result.rows.length) fail(404, '未找到此巡游点位')
        return { point: await readPoint(tx, tenantId, roomId, result.rows[0].id) }
      }, { adminOnly: true, lockRoom: true })
    })

    app.post(`${path}/routes`, { onRequest: noStore }, async (request, reply) => {
      const input = routeInput(request.body)
      const route = await scope(request, async (tx, tenantId, roomId) => {
        await requireRobot(tx, tenantId, roomId, input.robotId)
        const count = await tx.query('SELECT count(*)::int AS count FROM legacy_tour_routes WHERE tenant_id=$1 AND room_id=$2 AND robot_id=$3',
          [tenantId, roomId, input.robotId])
        if (count.rows[0].count >= 100) fail(409, '每台老机器最多保存 100 条路线')
        const routeId = randomUUID()
        await tx.query(`INSERT INTO legacy_tour_routes(id,tenant_id,room_id,robot_id,name,repeat_count)
          VALUES($1,$2,$3,$4,$5,$6)`, [routeId, tenantId, roomId, input.robotId, input.name, input.repeatCount])
        await replaceRouteItems(tx, tenantId, roomId, input.robotId, routeId, input.pointIds)
        return readRoute(tx, tenantId, roomId, routeId)
      }, { lockRoom: true })
      return reply.code(201).send({ route })
    })

    app.put(`${path}/routes/:id`, { onRequest: noStore }, request => {
      const input = routeInput(request.body, { update: true })
      return scope(request, async (tx, tenantId, roomId) => {
        const routeId = id(request.params.id)
        const previous = (await tx.query(`SELECT * FROM legacy_tour_routes
          WHERE tenant_id=$1 AND room_id=$2 AND id=$3 FOR UPDATE`, [tenantId, roomId, routeId])).rows[0]
        if (!previous) fail(404, '未找到此巡游路线')
        await requireNoActiveRoute(tx, tenantId, roomId, routeId)
        if (previous.version !== input.version) fail(409, '路线版本已变化，请刷新后重试')
        await tx.query(`UPDATE legacy_tour_routes SET name=$1,repeat_count=$2,status='draft',updated_at=now()
          WHERE tenant_id=$3 AND room_id=$4 AND id=$5`, [input.name, input.repeatCount, tenantId, roomId, routeId])
        await replaceRouteItems(tx, tenantId, roomId, previous.robot_id, routeId, input.pointIds)
        return { route: await readRoute(tx, tenantId, roomId, routeId) }
      }, { lockRoom: true })
    })

    app.post(`${path}/routes/:id/publish`, { onRequest: noStore }, request => {
      object(request.body, ['version'], ['version'])
      const version = integer(request.body.version, '路线版本', 0, 1000000000)
      return scope(request, async (tx, tenantId, roomId) => {
        const routeId = id(request.params.id)
        const route = (await tx.query(`SELECT * FROM legacy_tour_routes
          WHERE tenant_id=$1 AND room_id=$2 AND id=$3 FOR UPDATE`, [tenantId, roomId, routeId])).rows[0]
        if (!route) fail(404, '未找到此巡游路线')
        await requireNoActiveRoute(tx, tenantId, roomId, routeId)
        if (route.version !== version) fail(409, '路线版本已变化，请刷新后重试')
        if (version >= 1000000000) fail(409, '路线版本已达到上限')
        await validateRoutePoints(tx, tenantId, roomId, route.robot_id, routeId)
        await tx.query(`UPDATE legacy_tour_routes SET status='published',version=version+1,updated_at=now()
          WHERE tenant_id=$1 AND room_id=$2 AND id=$3`, [tenantId, roomId, routeId])
        return { route: await readRoute(tx, tenantId, roomId, routeId) }
      }, { lockRoom: true })
    })

    app.post(`${path}/routes/:id/control`, { onRequest: noStore }, async (request, reply) => {
      object(request.body, ['action', 'decision'], ['action'])
      const action = choice(request.body.action, [...ACTIONS, 'decide'], '控制动作')
      if (action === 'decide') {
        const decision = choice(request.body.decision, ['retry', 'play-in-place', 'skip', 'stop'], '处理动作')
        if (typeof runtime?.decide !== 'function') return reply.code(503).send({ error: '巡游执行运行时不可用' })
        return scope(request, async (tx, tenantId, roomId) => {
          const routeId = id(request.params.id)
          const route = (await tx.query(`SELECT * FROM legacy_tour_routes
            WHERE tenant_id=$1 AND room_id=$2 AND id=$3 FOR UPDATE`, [tenantId, roomId, routeId])).rows[0]
          if (!route) fail(404, '未找到此巡游路线')
          const active = (await tx.query(`SELECT * FROM legacy_tour_runs
            WHERE tenant_id=$1 AND room_id=$2 AND robot_id=$3 AND route_id=$4 AND state IN ${ACTIVE_STATES}
            ORDER BY started_at DESC,id DESC LIMIT 1 FOR UPDATE`,
          [tenantId, roomId, route.robot_id, routeId])).rows[0]
          if (!active) fail(409, '这条路线没有等待处理的运行记录')
          if (active.phase !== 'needs_decision') fail(409, '这条运行记录不需要处理')
          const robot = await requireRobot(tx, tenantId, roomId, route.robot_id)
          let result
          try {
            result = await runtime.decide({ tenantId, roomId, robotId: route.robot_id,
              deviceId: robot.device_id, routeId, runId: active.id }, decision)
          } catch (error) {
            if (error?.statusCode >= 400 && error.statusCode < 500) throw error
            return reply.code(502).send({ error: '巡游处理失败' })
          }
          if (result?.status === 'stale' || result?.status === 'missing') fail(409, '这条运行记录已不在等待处理')
          const state = result?.status === 'stopped' ? 'stopped' : 'running'
          const phase = result?.status === 'speaking' ? 'speaking'
            : result?.status === 'skipped' || result?.status === 'navigating' ? 'navigating'
              : result?.status === 'stopped' ? 'stopped' : active.phase
          await tx.query(`UPDATE legacy_tour_runs SET state=$1,phase=$5,updated_at=now(),
            ended_at=CASE WHEN $1='stopped' THEN now() ELSE ended_at END
            WHERE tenant_id=$2 AND room_id=$3 AND id=$4`, [state, tenantId, roomId, active.id, phase])
          await tx.query(`INSERT INTO legacy_tour_run_events(id,tenant_id,room_id,robot_id,route_id,run_id,action,actor_user_id)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [randomUUID(), tenantId, roomId, route.robot_id, routeId,
            active.id, `decide:${decision}`, request.auth.userId])
          return { run: { id: active.id, state, phase }, decision, result: result?.status ?? null }
        }, { lockRoom: true })
      }
      if (typeof runtime?.[action] !== 'function') return reply.code(503).send({ error: '巡游执行运行时不可用' })
      return scope(request, async (tx, tenantId, roomId) => {
        const routeId = id(request.params.id)
        const route = (await tx.query(`SELECT * FROM legacy_tour_routes
          WHERE tenant_id=$1 AND room_id=$2 AND id=$3 FOR UPDATE`, [tenantId, roomId, routeId])).rows[0]
        if (!route) fail(404, '未找到此巡游路线')
        if (action === 'start' && route.status !== 'published') fail(409, '只有已发布路线才能启动')
        const active = (await tx.query(action === 'start' ? `SELECT * FROM legacy_tour_runs
          WHERE tenant_id=$1 AND room_id=$2 AND robot_id=$3 AND state IN ${ACTIVE_STATES}
          ORDER BY started_at DESC,id DESC LIMIT 1 FOR UPDATE` : `SELECT * FROM legacy_tour_runs
          WHERE tenant_id=$1 AND room_id=$2 AND robot_id=$3 AND route_id=$4 AND state IN ${ACTIVE_STATES}
          ORDER BY started_at DESC,id DESC LIMIT 1 FOR UPDATE`,
        action === 'start' ? [tenantId, roomId, route.robot_id] : [tenantId, roomId, route.robot_id, routeId])).rows[0]
        if (action === 'start' && active) fail(409, '此机器已有运行或状态未知的路线，请先停止')
        if (action !== 'start' && !active) fail(409, '此路线没有可控制的运行记录')
        if (action === 'pause' && active.state !== 'running') fail(409, '只有运行中的路线才能暂停')
        if (action === 'resume' && active.state !== 'paused') fail(409, '只有已暂停路线才能继续')
        if (action === 'skip' && active.state !== 'running') fail(409, '只有运行中的路线才能跳过')
        const runId = active?.id ?? randomUUID()
        if (action === 'start') await validateRoutePoints(tx, tenantId, roomId, route.robot_id, routeId)
        const items = await tx.query(`SELECT point_id FROM legacy_tour_route_items
          WHERE tenant_id=$1 AND room_id=$2 AND robot_id=$3 AND route_id=$4 ORDER BY position`,
        [tenantId, roomId, route.robot_id, routeId])
        const robot = await requireRobot(tx, tenantId, roomId, route.robot_id)
        const context = {
          tenantId, roomId, robotId: route.robot_id, deviceId: robot.device_id, routeId,
          runId, version: route.version, repeatCount: route.repeat_count,
          pointIds: items.rows.map(item => item.point_id),
        }
        let runtimeResult
        try { runtimeResult = await runtime[action](context) } catch (error) {
          if (error?.statusCode >= 400 && error.statusCode < 500) throw error
          return reply.code(502).send({ error: '巡游执行失败' })
        }
        if (action === 'start') {
          await tx.query(`INSERT INTO legacy_tour_runs(id,tenant_id,room_id,robot_id,route_id,route_version,state,started_by)
            VALUES($1,$2,$3,$4,$5,$6,'running',$7)`,
          [runId, tenantId, roomId, route.robot_id, routeId, route.version, request.auth.userId])
        } else {
          const state = action === 'pause' ? 'paused' : action === 'resume' ? 'running' : action === 'stop' ? 'stopped' : active.state
          const phase = runtimeResult?.phase ?? (action === 'pause' || action === 'stop' ? state : active.phase)
          await tx.query(`UPDATE legacy_tour_runs SET state=$1,phase=$5,
            updated_at=now(),ended_at=CASE WHEN $1='stopped' THEN now() ELSE ended_at END
            WHERE tenant_id=$2 AND room_id=$3 AND id=$4`, [state, tenantId, roomId, runId, phase])
        }
        await tx.query(`INSERT INTO legacy_tour_run_events(id,tenant_id,room_id,robot_id,route_id,run_id,action,actor_user_id)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [randomUUID(), tenantId, roomId, route.robot_id, routeId, runId, action, request.auth.userId])
        const run = (await tx.query('SELECT * FROM legacy_tour_runs WHERE tenant_id=$1 AND room_id=$2 AND id=$3',
          [tenantId, roomId, runId])).rows[0]
        return { action, run: publicRun(run) }
      }, { lockRoom: true })
    })
  }

  registerScope({ path: '/api/v1/rooms/:roomId/legacy' })
  registerScope({ path: '/api/v1/admin/customers/:tenantId/sets/:roomId/legacy', admin: true })
}
