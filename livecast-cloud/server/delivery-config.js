import { choice, fail, id, object, text } from './validation.js'
import { PROFILE_KINDS, publicProfile, validateProfile, getSetService } from './profiles.js'
import { requirePlatformAdmin } from './admin.js'
import { SECRET_FIELDS, configuredSecrets, setSecretScope } from './secrets.js'

export const defaultOptions = { ttsCluster:'volcano_tts', ttsResourceId:'seed-tts-1.0', ttsTimeoutMs:30000, llmTimeoutMs:8000, llmMaxTokens:4096 }
// A service profile belongs to one playback path. Changing barrage voice or
// model must not stop a stationary loop, and vice versa. Tour transition has no
// running path yet, so its profile change stops nothing.
const PROFILE_CHANGE_AFFECTS = Object.freeze({ barrage:'barrage', cruise:'all', transit:'none' })
export function configurationChangeAffects(kind) {
  return PROFILE_CHANGE_AFFECTS[kind] || 'all'
}
function options(input = {}) {
  object(input, Object.keys(defaultOptions))
  const v = { ...defaultOptions, ...input }
  for (const key of ['ttsCluster','ttsResourceId']) v[key] = text(v[key], key, 120, {empty:true})
  for (const [key,min,max] of [['ttsTimeoutMs',1000,120000],['llmTimeoutMs',1000,120000],['llmMaxTokens',64,16384]]) {
    if (!Number.isInteger(v[key]) || v[key]<min || v[key]>max) fail(400, `${key} 须为 ${min}–${max} 的整数`)
  }
  return v
}
function revision(value) { if (!Number.isSafeInteger(value) || value<0) fail(400,'请提供有效的配置版本'); return value }
// Callers hold the account lock, then the room lock. Reset canonical service
// settings without decrypting retired credentials or changing room/prompt data.
export async function resetRoomServiceConfiguration(tx, tenantId, roomId, { kinds = PROFILE_KINDS, revisions } = {}) {
  const rows=(await tx.query('SELECT kind,revision FROM room_speech_profiles WHERE tenant_id=$1 AND room_id=$2 FOR UPDATE',[tenantId,roomId])).rows
  const next={}
  for(const kind of kinds){
    const current=Number(rows.find(row=>row.kind===kind)?.revision??0)
    if(revisions && current!==revisions[kind])fail(409,'配置已更新，请重新读取后再清空')
    if(current>=Number.MAX_SAFE_INTEGER)fail(409,'配置版本达到上限')
    next[kind]=current+1
  }
  for(const kind of kinds){
    await tx.query(`INSERT INTO room_speech_profiles(tenant_id,room_id,kind,provider,model,voice,fallback_provider,fallback_model,deepseek_platform,connection_options,credentials_encrypted,revision)
      VALUES($1,$2,$3,'doubao','','','none','','official',$4,NULL,$5)
      ON CONFLICT(tenant_id,room_id,kind) DO UPDATE SET provider=EXCLUDED.provider,model=EXCLUDED.model,voice=EXCLUDED.voice,
      fallback_provider=EXCLUDED.fallback_provider,fallback_model=EXCLUDED.fallback_model,deepseek_platform=EXCLUDED.deepseek_platform,
      connection_options=EXCLUDED.connection_options,credentials_encrypted=NULL,revision=EXCLUDED.revision,updated_at=now()`,
      [tenantId,roomId,kind,JSON.stringify(defaultOptions),next[kind]])
  }
  return next
}
export async function readDelivery(tx, tenantId, roomId, kind, vault) {
  const row=(await tx.query(`SELECT * FROM room_speech_profiles WHERE tenant_id=$1 AND room_id=$2 AND kind=$3`,[tenantId,roomId,kind])).rows[0]
  const secrets=vault.open(row?.credentials_encrypted,tenantId,setSecretScope(roomId,kind))
  return {row,secrets}
}
export async function roomConfigurationStatus(tx,tenantId,roomId) {
  const row=(await tx.query("SELECT model,credentials_encrypted FROM room_speech_profiles WHERE tenant_id=$1 AND room_id=$2 AND kind='cruise'",[tenantId,roomId])).rows[0]
  return {configured:Boolean(row?.model && row?.credentials_encrypted)}
}
export function ready(profile,secrets) {
  if(!profile?.model) return false
  const key=profile.provider==='deepseek' && profile.deepseek_platform==='ark'?'deepseekArkKey':`${profile.provider}Key`
  return Boolean(secrets[key])
}
export async function registerDeliveryConfig(app,{vault}) {
  const audit=(tx,request,tenantId,roomId,eventType,rev)=>app.audit.recordWithinTenant(tx,{
    tenantId,actorUserId:request.auth.userId,targetId:roomId,eventType,outcome:'success',...(rev===undefined?{}:{revision:rev})
  })
  for(const admin of [false,true]) {
    const base=admin?'/api/v1/admin/customers/:tenantId/sets/:roomId':'/api/v1/rooms/:roomId'
    const scoped=async(request,write,eventType,fn)=>{
      if(admin) await requirePlatformAdmin(app.database,request.auth.userId)
      const tenantId=admin?id(request.params.tenantId):request.auth.tenantId,roomId=id(request.params.roomId)
      if(eventType) await app.audit.prepare({tenantId,eventType})
      return app.database.withTenant(tenantId,async tx=>{
        if(admin) await requirePlatformAdmin(tx,request.auth.userId,{lock:write})
        const service=await getSetService(tx,tenantId,roomId,{lock:true})
        if(!admin && !service.byokEnabled) fail(403,'此账号尚未获准自行配置第三方服务')
        return fn(tx,tenantId,roomId,service)
      })
    }
    app.get(base+'/configuration',async request=>{
      object(request.query,[])
      return scoped(request,false,admin?'admin.configuration_viewed':'configuration.viewed',async(tx,t,r,service)=>{
        const groups=[]
        for(const kind of PROFILE_KINDS){
          const {row,secrets}=await readDelivery(tx,t,r,kind,vault)
          groups.push({...publicProfile(row??{room_id:r,kind,provider:'doubao',model:'',voice:'',fallback_provider:'none'}),
            connectionOptions:Object.fromEntries(Object.entries(defaultOptions).map(([key,value])=>[key,row?.connection_options?.[key]??value])), configured:configuredSecrets(secrets),ready:ready(row,secrets)})
        }
        await audit(tx,request,t,r,admin?'admin.configuration_viewed':'configuration.viewed')
        return {service,groups,ttsAvailable:true}
      })
    })
    app.put(base+'/configuration/:kind',async request=>{
      object(request.body,['revision','profile','credentials','currentPassword'],['revision','profile'])
      const kind=choice(request.params.kind,PROFILE_KINDS,'配置组'),expected=revision(request.body.revision)
      const {connectionOptions,...fields}=request.body.profile??{}
      if(fields.promptMode && fields.promptMode!=='default' || fields.customPrompt || fields.styleRequirement)fail(403,'请在独立提示词管理中设置规则')
      const value=validateProfile({promptMode:'default',customPrompt:'',styleRequirement:'',...fields}),extra=options(connectionOptions)
      const patch=request.body.credentials??{};object(patch,SECRET_FIELDS)
      for(const v of Object.values(patch))if(typeof v!=='string'||v.length>4096||/[\r\n\x00]/.test(v))fail(400,'凭据格式无效')
      const result=await scoped(request,true,admin?'admin.configuration_updated':'configuration.updated',async(tx,t,r)=>{
        const {row,secrets}=await readDelivery(tx,t,r,kind,vault)
        if(Number(row?.revision??0)!==expected)fail(409,'此组配置已更新，请重新读取后再保存')
        if(expected>=Number.MAX_SAFE_INTEGER)fail(409,'配置版本达到上限')
        for(const [k,v] of Object.entries(patch))if(v.trim())secrets[k]=v.trim();else delete secrets[k]
        const envelope=Object.keys(patch).length
          ? (Object.keys(secrets).length?vault.seal(secrets,t,setSecretScope(r,kind)):null)
          : (row?.credentials_encrypted??null)
        await tx.query(`INSERT INTO room_speech_profiles(tenant_id,room_id,kind,provider,model,voice,fallback_provider,fallback_model,deepseek_platform,connection_options,credentials_encrypted,revision)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(tenant_id,room_id,kind) DO UPDATE SET
          provider=EXCLUDED.provider,model=EXCLUDED.model,voice=EXCLUDED.voice,fallback_provider=EXCLUDED.fallback_provider,
          fallback_model=EXCLUDED.fallback_model,deepseek_platform=EXCLUDED.deepseek_platform,connection_options=EXCLUDED.connection_options,
          credentials_encrypted=EXCLUDED.credentials_encrypted,revision=EXCLUDED.revision,prompt_mode='default',custom_prompt='',style_requirement='',updated_at=now()`,
          [t,r,kind,value.provider,value.model,value.voice,value.fallbackProvider,value.fallbackModel,value.deepseekPlatform,JSON.stringify(extra),envelope,expected+1])
        await audit(tx,request,t,r,admin?'admin.configuration_updated':'configuration.updated',expected+1)
        return {revision:expected+1,configured:configuredSecrets(secrets),tenantId:t,roomId:r,kind}
      })
      request.roomProgramAffects=configurationChangeAffects(result.kind)
      app.onRoomProgramChanged?.({...result,affects:request.roomProgramAffects})
      return {revision:result.revision,configured:result.configured}
    })
    app.delete(base+'/configuration/:kind',async(request,reply)=>{
      object(request.body,['revision'],['revision'])
      const kind=choice(request.params.kind,PROFILE_KINDS,'配置组'),expected=revision(request.body.revision)
      const eventType=admin?'admin.configuration_updated':'configuration.updated'
      const result=await scoped(request,true,eventType,async(tx,t,r)=>{
        const revisions=await resetRoomServiceConfiguration(tx,t,r,{kinds:[kind],revisions:{[kind]:expected}})
        await audit(tx,request,t,r,eventType,revisions[kind])
        return {tenantId:t,roomId:r,revision:revisions[kind],kind}
      })
      request.roomProgramAffects=configurationChangeAffects(result.kind)
      app.onRoomProgramChanged?.({...result,affects:request.roomProgramAffects})
      reply.header('Cache-Control','no-store')
      return {revision:result.revision,configured:configuredSecrets({})}
    })
    app.delete(base+'/configuration',async(request,reply)=>{
      object(request.body,['revisions'],['revisions'])
      object(request.body.revisions,PROFILE_KINDS,PROFILE_KINDS)
      const expected=Object.fromEntries(PROFILE_KINDS.map(kind=>[kind,revision(request.body.revisions[kind])]))
      const eventType=admin?'admin.configuration_updated':'configuration.updated'
      const result=await scoped(request,true,eventType,async(tx,t,r)=>{
        const revisions=await resetRoomServiceConfiguration(tx,t,r,{revisions:expected})
        await audit(tx,request,t,r,eventType)
        return {tenantId:t,roomId:r,revisions}
      })
      request.roomProgramAffects='all'
      app.onRoomProgramChanged?.({...result,affects:request.roomProgramAffects})
      reply.header('Cache-Control','no-store')
      return {revisions:result.revisions}
    })
    app.delete(base+'/configuration/:kind/credentials/:field',async (request,reply)=>{
      object(request.body,['revision'],['revision'])
      const kind=choice(request.params.kind,PROFILE_KINDS,'配置组')
      const field=choice(request.params.field,SECRET_FIELDS,'凭据字段'),expected=revision(request.body.revision)
      // An authenticated, authorized session may clear one key without revealing it.
      // Reuse the configuration write audit and tenant/service locks, but never
      // accept profile changes or replacement credential values on this route.
      const result=await scoped(request,true,admin?'admin.configuration_updated':'configuration.updated',async(tx,t,r)=>{
        const {row,secrets}=await readDelivery(tx,t,r,kind,vault)
        if(Number(row?.revision??0)!==expected)fail(409,'此组配置已更新，请重新读取后再清空')
        if(expected>=Number.MAX_SAFE_INTEGER)fail(409,'配置版本达到上限')
        delete secrets[field]
        const envelope=Object.keys(secrets).length?vault.seal(secrets,t,setSecretScope(r,kind)):null
        await tx.query(`INSERT INTO room_speech_profiles(tenant_id,room_id,kind,credentials_encrypted,revision)
          VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,room_id,kind) DO UPDATE SET
          credentials_encrypted=EXCLUDED.credentials_encrypted,revision=EXCLUDED.revision,updated_at=now()`,
          [t,r,kind,envelope,expected+1])
        await audit(tx,request,t,r,admin?'admin.configuration_updated':'configuration.updated',expected+1)
        return {revision:expected+1,configured:configuredSecrets(secrets),tenantId:t,roomId:r,kind}
      })
      request.roomProgramAffects=configurationChangeAffects(result.kind)
      app.onRoomProgramChanged?.({...result,affects:request.roomProgramAffects})
      reply.header('Cache-Control','no-store')
      return {revision:result.revision,configured:result.configured}
    })
    app.post(base+'/configuration/:kind/reveal', { config: { rateLimit: { max: 6, timeWindow: '1 minute' } } }, async (request,reply)=>{
      object(request.body??{},['currentPassword'])
      const kind=choice(request.params.kind,PROFILE_KINDS,'配置组')
      const result=await scoped(request,true,admin?'admin.credential_revealed':'credential.revealed',async(tx,t,r)=>{
        const {row,secrets}=await readDelivery(tx,t,r,kind,vault)
        // Never return retired credentials, or place any credential in audit metadata.
        const credentials=Object.fromEntries(SECRET_FIELDS.filter(key=>typeof secrets[key]==='string').map(key=>[key,secrets[key]]))
        await audit(tx,request,t,r,admin?'admin.credential_revealed':'credential.revealed',Number(row?.revision??0))
        return {credentials,revision:Number(row?.revision??0)}
      })
      reply.header('Cache-Control','no-store')
      return result
    })
    app.put(base+'/connection-source',async request=>scoped(request,false,null,()=>{
      fail(410,'每间只有一份配置，服务来源切换接口已停用')
    }))
  }
}
