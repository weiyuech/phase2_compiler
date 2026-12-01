import { resetRoomServiceConfiguration, roomConfigurationStatus } from './delivery-config.js'
import { randomUUID } from 'node:crypto'
import { fail, id, object, text, liveUrl } from './validation.js'
import { getAccountService, getSetService, requireSet } from './profiles.js'

export async function requirePlatformAdmin(tx, userId, { lock = false } = {}) {
  const { rows } = await tx.query('SELECT public.livecast_platform_admin_check($1,$2) AS allowed', [userId, lock])
  if (rows[0]?.allowed !== true) fail(403, '此操作仅限平台管理员')
}
function pageNumber(query) {
  object(query, ['page','audience'])
  if (query.page === undefined) return 1
  if (typeof query.page !== 'string' || !/^[1-9]\d{0,5}$/.test(query.page)) fail(400, '分页参数无效')
  return Number(query.page)
}
async function requireCustomer(tx, tenantId, { lock = false } = {}) {
  const { rows } = await tx.query(`SELECT id FROM tenants WHERE id=$1${lock ? ' FOR UPDATE' : ''}`, [id(tenantId)])
  if (!rows.length) fail(404, '未找到此客户')
}

export async function registerAdmin(app) {
  const administrator = request => requirePlatformAdmin(app.database, request.auth.userId)
  app.get('/api/v1/admin/customers', async request => {
    await administrator(request)
    const page = pageNumber(request.query), pageSize = 25
    const audience=request.query.audience??'customers'
    if(!['customers','internal'].includes(audience))fail(400,'账号范围无效')
    const { rows } = await app.database.query('SELECT * FROM public.livecast_admin_customer_page($1,$2,$3,$4)',
      [request.auth.userId, audience, pageSize + 1, (page - 1) * pageSize])
    const customers = []
    for (const row of rows.slice(0, pageSize)) {
      const service = await app.database.withTenant(row.tenant_id, tx => getAccountService(tx, row.tenant_id))
      customers.push({ id: row.id, userId: row.id, tenantId: row.tenant_id, name: row.name, email: row.email,
        internal: audience==='internal', tenantName: row.tenant_name, createdAt: row.created_at, byokEnabled: service.byokEnabled, revision: service.revision })
    }
    return { customers, page, pageSize, hasMore: rows.length > pageSize }
  })
  app.get('/api/v1/admin/attention', async request => {
    await administrator(request)
    const { rows } = await app.database.query('SELECT * FROM public.livecast_admin_attention($1)', [request.auth.userId])
    return { items: rows.map(row => ({ tenantId: row.tenant_id, customerName: row.tenant_name,
      roomId: row.room_id, roomName: row.room_name, routeId: row.route_id, runId: row.run_id, since: row.since })) }
  })

  app.get('/api/v1/admin/customers/:tenantId/sets', async request => {
    await administrator(request)
    const tenantId = id(request.params.tenantId)
    await app.audit.prepare({tenantId,eventType:'admin.customer_workspace_opened'})
    return app.database.withTenant(tenantId, async tx => {
      await requirePlatformAdmin(tx, request.auth.userId)
      await requireCustomer(tx, tenantId)
      const service = await getAccountService(tx, tenantId)
      const { rows } = await tx.query(`SELECT id,name,live_url FROM rooms
        WHERE tenant_id=$1 ORDER BY created_at,id LIMIT 100`, [tenantId])
      const sets=[]
      for(const row of rows)sets.push({id:row.id,name:row.name,liveUrl:row.live_url,
        ...await getSetService(tx,tenantId,row.id), configured:(await roomConfigurationStatus(tx,tenantId,row.id)).configured})
      const customer=(await tx.query(`SELECT t.id AS "tenantId",t.name,EXISTS(
        SELECT 1 FROM users u JOIN platform_admins a ON a.user_id=u.id WHERE u.tenant_id=t.id
      ) AS internal FROM tenants t WHERE t.id=$1`,[tenantId])).rows[0]
      await app.audit.recordWithinTenant(tx,{tenantId,actorUserId:request.auth.userId,eventType:'admin.customer_workspace_opened',outcome:'success'})
      return {service,sets,customer}
    })
  })
  app.post('/api/v1/admin/customers/:tenantId/sets', async (request,reply)=>{
    await administrator(request)
    object(request.body,['name','liveUrl'],['name'])
    const tenantId=id(request.params.tenantId),name=text(request.body.name,'直播间名称',80),url=liveUrl(request.body.liveUrl)
    const room=await app.database.withTenant(tenantId,async tx=>{
      await requirePlatformAdmin(tx,request.auth.userId,{lock:true});await requireCustomer(tx,tenantId,{lock:true})
      if(Number((await tx.query('SELECT count(*) AS count FROM rooms WHERE tenant_id=$1',[tenantId])).rows[0].count)>=50)fail(409,'每个账号最多 50 个直播间')
      return (await tx.query('INSERT INTO rooms(id,tenant_id,name,live_url) VALUES($1,$2,$3,$4) RETURNING id,name,live_url',[randomUUID(),tenantId,name,url])).rows[0]
    })
    reply.code(201);return {room:{id:room.id,name:room.name,liveUrl:room.live_url}}
  })
  app.patch('/api/v1/admin/customers/:tenantId/sets/:roomId', async request => {
    await administrator(request)
    object(request.body, ['name', 'liveUrl'])
    if (!Object.keys(request.body).length) fail(400, '请提供要修改的字段')
    const name = 'name' in request.body ? text(request.body.name, '直播间名称', 80) : null
    const url = 'liveUrl' in request.body ? liveUrl(request.body.liveUrl) : null
    const tenantId = id(request.params.tenantId), roomId = id(request.params.roomId)
    const eventType = 'admin.configuration_updated'
    await app.audit.prepare({ tenantId, eventType })
    return app.database.withTenant(tenantId, async tx => {
      await requirePlatformAdmin(tx, request.auth.userId, { lock: true })
      await requireCustomer(tx, tenantId)
      const previous = await requireSet(tx, tenantId, roomId, { lock: true })
      request.roomLiveUrlChanged = url !== null && url !== previous.live_url
      const { rows } = await tx.query('UPDATE rooms SET name=$1,live_url=$2,updated_at=now() WHERE tenant_id=$3 AND id=$4 RETURNING *',
        [name ?? previous.name, url ?? previous.live_url, tenantId, roomId])
      const row = rows[0], service = await getSetService(tx, tenantId, roomId)
      await app.audit.recordWithinTenant(tx, { tenantId, actorUserId: request.auth.userId, targetId: row.id, eventType, outcome: 'success' })
      return { room: { id: row.id, name: row.name, liveUrl: row.live_url, byokEnabled: service.byokEnabled,
        createdAt: row.created_at, updatedAt: row.updated_at } }
    })
  })
  app.get('/api/v1/admin/customers/:tenantId/service-access', async request => {
    await administrator(request)
    const tenantId = id(request.params.tenantId)
    return app.database.withTenant(tenantId, async tx => {
      await requirePlatformAdmin(tx, request.auth.userId)
      await requireCustomer(tx, tenantId)
      return { service: await getAccountService(tx, tenantId) }
    })
  })
  app.put('/api/v1/admin/customers/:tenantId/service-access', async request => {
    await administrator(request)
    object(request.body, ['byokEnabled','currentPassword'], ['byokEnabled'])
    if (typeof request.body.byokEnabled !== 'boolean') fail(400, '开通状态必须为布尔值')
    const tenantId = id(request.params.tenantId)
    await app.audit.prepare({tenantId,eventType:'account.client_config_permission_changed'})
    const result = await app.database.withTenant(tenantId, async tx => {
      await requirePlatformAdmin(tx, request.auth.userId, { lock: true })
      // Stable lock order: administrator identity, then account. Gated profile
      // and credential mutations lock the account FOR SHARE before the room.
      await requireCustomer(tx, tenantId, { lock: true })
      await requirePlatformAdmin(tx, request.auth.userId)
      if((await tx.query('SELECT 1 FROM users u JOIN platform_admins a ON a.user_id=u.id WHERE u.tenant_id=$1',[tenantId])).rows.length)fail(409,'喵飞内部账号使用管理员配置入口，无需开通客户配置权限')
      const previous = await getAccountService(tx, tenantId)
      if (previous.byokEnabled === request.body.byokEnabled) return { service: previous, changed: false }
      if (previous.revision >= Number.MAX_SAFE_INTEGER) fail(409, '授权修订号已达到上限')
      const revision = previous.revision + 1
      const resetRooms=[]
      if(request.body.byokEnabled){
        // The exclusive account lock blocks configuration reads/writes and room
        // creation until every existing room is reset and the grant is committed.
        const rooms=(await tx.query('SELECT id FROM rooms WHERE tenant_id=$1 ORDER BY id FOR UPDATE',[tenantId])).rows
        for(const room of rooms){
          await resetRoomServiceConfiguration(tx,tenantId,room.id)
          resetRooms.push(room.id)
          await app.audit.recordWithinTenant(tx,{tenantId,actorUserId:request.auth.userId,targetId:room.id,eventType:'admin.configuration_updated',outcome:'success'})
        }
      }
      await tx.query(`INSERT INTO account_service_access(tenant_id,byok_enabled,revision) VALUES($1,$2,$3)
        ON CONFLICT(tenant_id) DO UPDATE SET byok_enabled=EXCLUDED.byok_enabled,revision=EXCLUDED.revision,updated_at=now()`,
      [tenantId, request.body.byokEnabled, revision])
      await app.audit.recordWithinTenant(tx,{tenantId,actorUserId:request.auth.userId,eventType:'account.client_config_permission_changed',revision,outcome:'success'})
      return { service: await getAccountService(tx, tenantId), changed: true, resetRooms }
    })
    if (result.changed) {
      // Database authority is already committed. Notification is best effort;
      // workers also compare the persisted account revision before results.
      try { await app.onAccountServiceChanged?.({ tenantId, service: result.service }) } catch {}
      for(const roomId of result.resetRooms){
        try { await app.onRoomProgramChanged?.({tenantId,roomId}) } catch {}
      }
    }
    return { service: result.service }
  })
  app.put('/api/v1/admin/customers/:tenantId/sets/:roomId/service-access', async request => {
    await administrator(request)
    fail(410, '按组合授权接口已停用，请使用账号授权接口')
  })
  app.get('/api/v1/admin/customers/:tenantId/service-access-audit', async request => {
    await administrator(request)
    fail(410, '旧权限记录接口已停用，请使用安全审计记录页面')
  })
}
