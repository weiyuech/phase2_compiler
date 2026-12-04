import { registerRobotDevices } from './robot-devices.js'
import { registerRobotIssuance } from './robot-issuance.js'
import { createVendorRobotSource } from './runtime/vendor-robot-source.js'
import { createRobotAudioPreparer } from './robot-audio.js'
import { createServiceReadiness } from './service-readiness.js'
import { registerBarrageLive } from './barrage-live.js'
import { registerCustomerHandoff } from './customer-handoff.js'
import { registerFunctionTests } from './function-tests.js'
import { registerDeliveryConfig } from './delivery-config.js'
import { SECRET_FIELDS, configuredSecrets, setSecretScope } from './secrets.js'
import { rewritePoint } from './rewriter.js'
import { fail, id, object, choice } from './validation.js'
import { PROFILE_KINDS, publicProfile, getSetService, requireByokSet } from './profiles.js'
import { registerAssets } from './assets.js'
import { registerBarrageDocuments } from './barrage-documents.js'
import { getProgram, playbackProgramConfiguration } from './programs.js'
import { resolvePrompt } from './prompt-policy.js'
import { createManagedServices } from './managed-services.js'
import { registerLegacyTours } from './legacy-tours.js'
import { createLegacyTourRuntime } from './runtime/legacy-tour-runtime.js'
import { createDirectLegacyRuntime } from './runtime/direct-legacy-runtime.js'

export function createExtensions({ vault, fetchImpl = fetch, maxConcurrent = 8, synthesizePreview, origin = 'http://127.0.0.1:4173', managedServices = createManagedServices(), robotInventory = [], vendorRobotStateUrl, vendorRobotFetch, vendorPlaybackSocket, robotTlsProxyAddresses = [], production = false, barrageEnabled = false, robotSentenceInsertEnabled = false, robotSentenceInsertTrialScope = null, robotVerifyOwnership }) {
  const active = new Map()
  return async app => {
    await registerAssets(app, { signingKey: vault.audioSigningKey(), origin })
    const prepareRobotAudio = createRobotAudioPreparer({ app, vault, origin, fetchImpl, production })
    const probeService = createServiceReadiness({ app, vault, fetchImpl, synthesize: synthesizePreview })
    await registerRobotDevices(app, { inventory: robotInventory, vendorRobotStateUrl, vendorRobotFetch, vendorPlaybackSocket, tlsProxyAddresses: robotTlsProxyAddresses, production, prepareAudio: prepareRobotAudio, robotSentenceInsertEnabled, robotSentenceInsertTrialScope, verifyOwnership: robotVerifyOwnership, probeService })
    const directLegacyRuntime = await createDirectLegacyRuntime(app, {
      loadConfig: async () => {
        // The read function is SECURITY DEFINER because the runtime needs every
        // tenant's URL at startup. Migration 032 makes it answer only when this
        // transaction-local flag is set, so tenant transactions cannot read it.
        const { rows } = await app.database.transaction(async tx => {
          await tx.query("SELECT set_config('app.direct_legacy_sync', 'on', true)")
          return tx.query('SELECT * FROM public.livecast_direct_legacy_urls()')
        })
        return rows.map(row => ({ tenantId: row.tenant_id, roomId: row.room_id,
          deviceId: row.device_id, url: row.ws_url }))
      },
      prepareAudio: prepareRobotAudio,
      fetchImpl,
    })
    app.decorate('directLegacyRuntime', directLegacyRuntime)
    const legacyTourRuntime = createLegacyTourRuntime(app, { robotRuntime: () => directLegacyRuntime })
    app.decorate('legacyTourRuntime', legacyTourRuntime)
    await registerLegacyTours(app, { runtime: legacyTourRuntime })
    app.addHook('preClose', async () => { await legacyTourRuntime.close(); await directLegacyRuntime.close() })
    await registerRobotIssuance(app, { inventory: robotInventory, readVendor: createVendorRobotSource(vendorRobotStateUrl, vendorRobotFetch) })
    await registerBarrageLive(app, { enabled: barrageEnabled, probeService })
    await registerBarrageDocuments(app)
    await registerDeliveryConfig(app,{vault,managedServices})
    app.decorate('onAccountServiceChanged', ({ tenantId }) => {
      void app.barrageRuntime.stopTenant({ tenantId, reason: 'account-service-changed' }).catch(() => {})
      for (const operation of active.values()) {
        if (operation.tenantId === tenantId && operation.customerConfigurationTest) operation.controller.abort(new Error('账号服务权限已变更'))
      }
    })
    app.decorate('onRoomProgramChanged', ({tenantId,roomId,affects='all'}) => {
      // A room has two independent playback paths. A change to one must not tear
      // down the other: changing barrage knowledge while a stationary loop is
      // running should at most cancel a barrage reply, not stop the loop.
      // Unknown scopes stay conservative and stop both paths.
      if (!['barrage','stationary','tour','all','none'].includes(affects)) affects = 'all'
      if (affects === 'none') return
      if (affects === 'tour' || affects === 'all') {
        void app.legacyTourRuntime?.configurationChanged({ tenantId, roomId })?.catch(() => {})
      }
      if (affects === 'barrage' || affects === 'all') {
        void app.barrageRuntime.stopRoom({ tenantId, roomId, reason: 'room-program-changed' }).catch(() => {})
      }
      if (affects === 'barrage') {
        void app.robotRuntime.stop({ tenantId, roomId, source: 'barrage' }).catch(() => {})
      } else if (affects === 'stationary') {
        void app.robotRuntime.stop({ tenantId, roomId, source: 'stationary' }).catch(() => {})
      } else if (affects === 'tour') {
        void app.robotRuntime.stop({ tenantId, roomId, source: 'tour' }).catch(() => {})
        void app.robotRuntime.stop({ tenantId, roomId, source: 'transit' }).catch(() => {})
      } else {
        void app.robotRuntime.stop({ tenantId, roomId, preserveShortcut: true }).catch(() => {})
      }
      for (const operation of active.values()) {
        if (operation.tenantId !== tenantId || operation.roomId !== roomId) continue
        if (affects === 'barrage' && operation.purpose !== 'barrage') continue
        if (affects === 'stationary' && operation.purpose !== 'stationary') continue
        if (affects === 'tour') continue
        operation.controller.abort(new Error(affects === 'barrage' ? '弹幕资料已变更' : '播报模式或资料已变更'))
      }
    })
    const tenant = (request, fn) => app.database.withTenant(request.auth.tenantId, tx => fn(tx, request.auth.tenantId))
    for (const method of ['GET', 'PUT']) app.route({ method, url: '/api/v1/profiles/:kind/credentials', handler: async () => fail(410, '请使用直播组合专属的模型与语音设置页') })
    app.get('/api/v1/rooms/:roomId/profiles/:kind/credentials', async request => {
      const kind = choice(request.params.kind, PROFILE_KINDS, '播报分组')
      return tenant(request, async (tx, tenantId) => {
        const service = await requireByokSet(tx, tenantId, request.params.roomId, { lock: true })
        const { rows } = await tx.query('SELECT credentials_encrypted FROM room_speech_profiles WHERE tenant_id=$1 AND room_id=$2 AND kind=$3', [tenantId, service.roomId, kind])
        return { configured: configuredSecrets(vault.open(rows[0]?.credentials_encrypted, tenantId, setSecretScope(service.roomId, kind))) }
      })
    })
    app.put('/api/v1/rooms/:roomId/profiles/:kind/credentials', async request => tenant(request,async(tx,tenantId)=>{
      await getSetService(tx,tenantId,request.params.roomId)
      fail(410,'独立凭据写入接口已停用，请使用直播间的模型与语音设置页')
    }))
    for (const purpose of ['point','stationary']) app.post(purpose==='point'?'/api/v1/rooms/:roomId/points/:id/rewrite':'/api/v1/rooms/:roomId/stationary/rewrite', { config: { rateLimit: { max: 12, timeWindow: '1 minute' } } }, async (request, reply) => {
      object(request.body, [])
      const owner = request.auth.tenantId
      const roomId = id(request.params.roomId)
      const key = JSON.stringify([owner, roomId])
      if (active.has(key) || active.size >= maxConcurrent || [...active.values()].filter(item => item.tenantId === owner).length >= 4) fail(429, '已有改写正在准备，请稍后重试')
      const controller = new AbortController()
      active.set(key, { controller, tenantId: owner, roomId, purpose })
      const cancel = () => { if (!reply.raw.writableFinished) controller.abort(new Error('请求已取消')) }
      request.raw.once('aborted', cancel); reply.raw.once('close', cancel)
      let monitor
      try {
        const data = await tenant(request, async (tx, tenantId) => {
          const service = await getSetService(tx, tenantId, roomId, { lock: true })
          const program = await getProgram(tx,tenantId,roomId,{allGroups:false})
          if(purpose==='point'&&program.mode!==purpose) fail(409,'请先在直播控制中切换并保存对应播报模式')
          if(purpose==='stationary'&&program.stationarySpeech.route==='mp3')fail(409,'MP3 路线直接播放已选音频，不调用提示词、LLM 或 TTS')
          const policy = await resolvePrompt(tx,tenantId,purpose)
          let point
          if(purpose==='point'){
            point=(await tx.query('SELECT * FROM points WHERE tenant_id=$1 AND room_id=$2 AND id=$3',[tenantId,roomId,id(request.params.id)])).rows[0]
            if(!point)fail(404,'未找到此点位')
            if(point.play_mode!=='tts')fail(409,'音频素材模式无需改写')
          }else{
            if(!program.stationaryText.trim())fail(409,'未填写定点资料，仅处理弹幕，不生成讲解')
            point={body:program.stationaryText}
          }
          const profile = (await tx.query("SELECT * FROM room_speech_profiles WHERE tenant_id=$1 AND room_id=$2 AND kind='cruise'", [tenantId, roomId])).rows[0]
          if (!profile) fail(409, '请先在本组合的模型与语音页面配置讲解服务')
          return { point, service, program, policy, profile, secrets: vault.open(profile.credentials_encrypted, tenantId, setSecretScope(roomId, 'cruise')) }
        })
        const verifyAccess = async () => {
          controller.signal.throwIfAborted()
          try {
            const {service,program,policy,profileRevision} = await tenant(request,async(tx,tenantId)=>{
              const current=await getSetService(tx,tenantId,roomId)
              const profile=(await tx.query(`SELECT revision FROM room_speech_profiles WHERE tenant_id=$1 AND room_id=$2 AND kind='cruise'`,[tenantId,roomId])).rows[0]
              return {service:current,program:await getProgram(tx,tenantId,roomId,{allGroups:false}),policy:await resolvePrompt(tx,tenantId,purpose),profileRevision:Number(profile?.revision??0)}
            })
            if(profileRevision!==Number(data.profile.revision??0))throw new Error('服务配置已更新')
            if(JSON.stringify(playbackProgramConfiguration(program,purpose))!==JSON.stringify(playbackProgramConfiguration(data.program,purpose)) || policy.revision!==data.policy.revision)throw new Error('播报模式、资料或提示词已更新')
            controller.signal.throwIfAborted()
          } catch (error) { controller.abort(error); throw error }
        }
        let checking = false
        monitor = setInterval(async () => {
          if (checking || controller.signal.aborted) return
          checking = true
          try { await verifyAccess() } catch { /* Abort closes provider requests; no secrets enter logs. */ }
          finally { checking = false }
        }, 800)
        monitor.unref()
        try {
          const result = await rewritePoint({ ...data, text: data.point.body, signal: controller.signal,
            fetchImpl: async (url, options) => { await verifyAccess(); return fetchImpl(url, options) } })
          await verifyAccess()
          return result
        } catch (error) { fail(422, controller.signal.aborted ? '生成已取消，播报设置、提示词、服务权限或连接状态已变化' : error.message) }
      } finally {
        clearInterval(monitor); active.delete(key)
        request.raw.removeListener('aborted', cancel); reply.raw.removeListener('close', cancel)
      }
    })
    app.get('/api/v1/export', async () => fail(410,'请使用 POST 导出入口'))
    app.post('/api/v1/export', async (request, reply) => {
      object(request.body??{},['currentPassword'])
      await app.audit.prepare({tenantId:request.auth.tenantId,eventType:'workspace.content_exported'})
      const result = await tenant(request, async (tx, tenantId) => {
        const data = {
        format: 'miaofei-workspace', version: 2, exportedAt: new Date().toISOString(),
        rooms: (await tx.query('SELECT id,name,live_url FROM rooms WHERE tenant_id=$1 ORDER BY created_at,id', [tenantId])).rows,
        points: (await tx.query('SELECT id,room_id,name,body,play_mode,enabled,sort,audio_asset_id FROM points WHERE tenant_id=$1 ORDER BY room_id,sort,id', [tenantId])).rows,
        assets: (await tx.query('SELECT id,name,mime,sample_rate,channels,duration_ms,octet_length(bytes) AS size,stationary_group_id FROM audio_assets WHERE tenant_id=$1 ORDER BY created_at,id', [tenantId])).rows,
        programs: (await tx.query('SELECT room_id,mode,stationary_text,active_stationary_group_id,barrage_knowledge,barrage_knowledge_source,revision FROM room_programs WHERE tenant_id=$1 ORDER BY room_id',[tenantId])).rows,
        stationaryGroups: (await tx.query('SELECT room_id,id,name,body,position FROM room_stationary_groups WHERE tenant_id=$1 ORDER BY room_id,position',[tenantId])).rows,
        flowRoutes: (await tx.query('SELECT room_id,flow,scene,route,playback_mode FROM room_flow_routes WHERE tenant_id=$1 ORDER BY room_id,flow,scene',[tenantId])).rows,
        flowAudio: (await tx.query('SELECT room_id,flow,scene,asset_id,position FROM room_flow_audio WHERE tenant_id=$1 ORDER BY room_id,flow,scene,position',[tenantId])).rows,
        roomAudioAssets: (await tx.query('SELECT room_id,asset_id FROM room_audio_assets WHERE tenant_id=$1 ORDER BY room_id,asset_id',[tenantId])).rows,
        legacyTourRobots: (await tx.query('SELECT id,room_id,device_id,created_at FROM legacy_tour_robots WHERE tenant_id=$1 ORDER BY room_id,created_at,id',[tenantId])).rows,
        legacyTourPoints: (await tx.query(`SELECT id,room_id,robot_id,map_name,path_name,goal_id,goal_object,name,body,play_mode,verified,verified_at,source_hash,source_path,created_at,updated_at FROM legacy_tour_points WHERE tenant_id=$1 ORDER BY room_id,robot_id,created_at,id`,[tenantId])).rows,
        legacyTourRoutes: (await tx.query('SELECT id,room_id,robot_id,name,status,version,repeat_count,source_hash,created_at,updated_at FROM legacy_tour_routes WHERE tenant_id=$1 ORDER BY room_id,robot_id,created_at,id',[tenantId])).rows,
        legacyTourRouteItems: (await tx.query('SELECT room_id,robot_id,route_id,point_id,position FROM legacy_tour_route_items WHERE tenant_id=$1 ORDER BY room_id,robot_id,route_id,position',[tenantId])).rows,
        legacyTourPointAudio: (await tx.query('SELECT room_id,robot_id,point_id,asset_id,position FROM legacy_tour_point_audio WHERE tenant_id=$1 ORDER BY room_id,robot_id,point_id,position',[tenantId])).rows,
        barrageDocuments: (await tx.query('SELECT room_id,id,name,mime,octet_length(bytes) AS size,extracted_text,created_at FROM room_barrage_documents WHERE tenant_id=$1 ORDER BY room_id',[tenantId])).rows,
        audioFilesIncluded: false,
        documentFilesIncluded: false,
        note: '此 JSON 包含内容、设置和音频关联；音频文件请在素材库单独下载。API 密钥不包含在导出中。',
        profiles: (await tx.query('SELECT p.* FROM room_speech_profiles p WHERE p.tenant_id=$1 ORDER BY p.room_id,p.kind', [tenantId])).rows.map(row => {
          const { credentialsConfigured, ...profile } = publicProfile(row); return { ...profile, roomId: row.room_id }
        }),
        }
        await app.audit.recordWithinTenant(tx,{tenantId,actorUserId:request.auth.userId,eventType:'workspace.content_exported',outcome:'success'})
        return data
      })
      reply.header('Cache-Control','no-store')
      reply.header('Content-Disposition', 'attachment; filename="miaofei-workspace.json"')
      return result
    })
    await registerCustomerHandoff(app, { vault })
    await registerFunctionTests(app, { vault, managedServices, active, maxConcurrent, fetchImpl, ...(synthesizePreview ? { synthesize: synthesizePreview } : {}) })
    // preClose runs before waiting for in-flight HTTP requests to drain.
    app.addHook('preClose', async () => { for (const { controller } of active.values()) controller.abort(new Error('服务正在关闭')) })
  }
}
