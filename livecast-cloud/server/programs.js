import {fail,id,object,text,choice} from './validation.js'
import {MAX_ASSETS} from './assets.js'
import {requireSet} from './profiles.js'
import {requirePlatformAdmin} from './admin.js'
import {PROMPTS,resolvePrompt,publicPromptStatus} from './prompt-policy.js'
import {platformForUrl,platformLevels} from './runtime/live-platforms.js'
const BARRAGE_PROGRAM_FIELDS = new Set(['barrageKnowledge','barrageNamed','barrageReplyRules','barragePlaybackMode'])
const STATIONARY_PROGRAM_FIELDS = new Set(['stationaryText','stationaryGroups','activeStationaryGroupId','stationarySpeech'])
const TOUR_PROGRAM_FIELDS = new Set(['tourTransitSpeech'])
export function programChangeScope(body={}){
 const changed=Object.keys(body).filter(key=>key!=='revision'&&key!=='currentPassword')
 if(!changed.length)return 'none'
 if(changed.every(key=>BARRAGE_PROGRAM_FIELDS.has(key)))return 'barrage'
 if(changed.every(key=>STATIONARY_PROGRAM_FIELDS.has(key)))return 'stationary'
 if(changed.every(key=>TOUR_PROGRAM_FIELDS.has(key)))return 'tour'
 return 'all'
}
export function playbackProgramConfiguration(program,source){
 // The editor revision spans every path. Playback must track the values its
 // own path uses, so an unrelated save cannot invalidate a prepared round.
 const common={mode:program.mode,speechSpeed:program.speechSpeed}
 if(source==='stationary')return {...common,stationaryGroups:program.stationaryGroups,
  activeStationaryGroupId:program.activeStationaryGroupId,stationaryText:program.stationaryText,
  stationarySpeech:program.stationarySpeech}
 if(source==='barrage')return {...common,barrageKnowledge:program.barrageKnowledge,
  barrageKnowledgeSource:program.barrageKnowledgeSource,barrageNamed:program.barrageNamed,
  barrageReplyRules:program.barrageReplyRules,barragePlaybackMode:program.barragePlaybackMode,
  levels:program.levels,platformLabel:program.platformLabel}
 if(source==='transit')return {...common,tourTransitSpeech:program.tourTransitSpeech}
 if(source==='tour'||source==='point'||source==='manual')return common
 return program
}
export function publicProgram(program){
 const {barrageKnowledge,...result}=program
 return result
}
export function checkProgramRevision(value,current){
 if(!Number.isSafeInteger(value)||value!==current)fail(409,'设置已在其他页面更新，请重新读取后再保存')
 if(current>=Number.MAX_SAFE_INTEGER)fail(409,'版本上限，请联系平台')
}
export async function getProgram(tx,tenantId,roomId,{allGroups=true}={}){
 await requireSet(tx,tenantId,roomId)
 const row=(await tx.query(`SELECT p.*,r.live_url,(
    SELECT json_agg(json_build_object('id',g.id,'name',g.name,'text',g.body) ORDER BY g.position)
    FROM room_stationary_groups g WHERE g.tenant_id=r.tenant_id AND g.room_id=r.id
    AND ($3::boolean OR g.id=coalesce(p.active_stationary_group_id,r.id))
   ) AS groups FROM rooms r LEFT JOIN room_programs p ON p.tenant_id=r.tenant_id AND p.room_id=r.id
   WHERE r.tenant_id=$1 AND r.id=$2`,[tenantId,roomId,allGroups])).rows[0]
 const stationaryGroups=row.groups
 const activeStationaryGroupId=row.active_stationary_group_id??roomId.toLowerCase()
 const activeGroup=stationaryGroups.find(group=>group.id===activeStationaryGroupId)
 const routes=(await tx.query('SELECT flow,scene,route,playback_mode FROM room_flow_routes WHERE tenant_id=$1 AND room_id=$2',[tenantId,roomId])).rows
 const audio=(await tx.query(`SELECT f.flow,f.scene,f.asset_id,a.name,a.sentence_end_ms
   FROM room_flow_audio f JOIN audio_assets a ON a.tenant_id=f.tenant_id AND a.id=f.asset_id
   WHERE f.tenant_id=$1 AND f.room_id=$2 ORDER BY f.position`,[tenantId,roomId])).rows
 const doc=(await tx.query('SELECT id,name,mime,octet_length(bytes) AS size,length(extracted_text) AS text_length,extracted_text,created_at FROM room_barrage_documents WHERE tenant_id=$1 AND room_id=$2',[tenantId,roomId])).rows[0]
 const speech=(flow,scene)=>{
  const route=routes.find(item=>item.flow===flow&&item.scene===scene)
  const list=audio.filter(item=>item.flow===flow&&item.scene===scene)
  return {route:route?.route??'tts',playbackMode:route?.playback_mode??'repeat-one',audioAssetIds:list.map(item=>item.asset_id),
   // Interruptive replies need a sentence boundary inside the track. Report the
   // ones that have none so the UI can disable the option instead of failing later.
   nonInsertable:list.filter(item=>!Array.isArray(item.sentence_end_ms)||!item.sentence_end_ms.length)
    .map(item=>({id:item.asset_id,name:item.name}))}
 }
 const source=row?.barrage_knowledge_source??'legacy'
 return {mode:row?.mode??'point',activeFlow:'stationary',stationaryGroups,activeStationaryGroupId,stationaryText:activeGroup.text,
  stationarySpeech:speech('stationary','speech'),tourTransitSpeech:{...speech('tour','transit'),
   enabled:row?.tour_transit_enabled??false,text:row?.tour_transit_text??''},
  barrageKnowledge:source==='file'?(doc?.extracted_text??''):source==='legacy'?(row?.barrage_knowledge??''):'',
  barrageKnowledgeSource:source,hasLegacyBarrageKnowledge:Boolean(row?.barrage_knowledge?.trim()),
 barrageKnowledgeFile:doc?{id:doc.id,name:doc.name,mime:doc.mime,size:doc.size,textLength:doc.text_length,createdAt:doc.created_at}:null,
 barrageNamed:row?.barrage_named??true,
 barragePlaybackMode:row?.barrage_playback_mode??'sequential',
 barrageReplyRules:{intervalMinutes:row?.barrage_interval_minutes??3,limit:row?.barrage_reply_limit??3,
  honorAbove:row?.barrage_honor_above??null,fanAbove:row?.barrage_fan_above??null},
 // The saved thresholds above are kept, but a platform that never reports levels
 // cannot satisfy them. The UI uses this to explain instead of offering a dead filter.
 levels:platformLevels(row?.live_url),
 platformLabel:platformForUrl(row?.live_url)?.label??'',
 speechSpeed:row?.speech_speed??100,
 revision:Number(row?.revision??0)}
}
function validateStationaryGroups(value,existingCount){
 if(!Array.isArray(value)||!value.length)fail(400,'每个直播间至少保留 1 个定点')
 if(value.length>Math.max(12,existingCount))fail(400,'每间最多 12 个定点，无法新增。')
 const groups=value.map(group=>{
  object(group,['id','name','text'],['id','name','text'])
  return {id:id(group.id).toLowerCase(),name:text(group.name,'定点名称',80),text:text(group.text,'定点讲解资料',50000,{empty:true})}
 })
 if(new Set(groups.map(group=>group.id)).size!==groups.length)fail(400,'定点编号重复')
 if(new Set(groups.map(group=>group.name)).size!==groups.length)fail(400,'定点名称重复')
 return groups
}
async function saveStationaryGroups(tx,tenantId,roomId,before,groups,activeId,legacyText){
 const next=groups??before.stationaryGroups.map(group=>({...group}))
 if(groups&&before.stationaryGroups.some(old=>!groups.some(group=>group.id===old.id)))fail(400,'保存时须保留已有定点')
 const active=next.find(group=>group.id===activeId)
 if(!active)fail(400,'当前定点不属于此直播间')
 if(legacyText!==undefined){
  if(groups&&active.text!==legacyText)fail(400,'当前定点资料与所选定点不一致')
  active.text=legacyText
 }
 for(const [position,group] of next.entries()){
  const old=before.stationaryGroups[position]
  if(old?.id===group.id&&old.name===group.name&&old.text===group.text)continue
  await tx.query(`INSERT INTO room_stationary_groups(tenant_id,room_id,id,name,body,position) VALUES($1,$2,$3,$4,$5,$6)
   ON CONFLICT(tenant_id,room_id,id) DO UPDATE SET name=EXCLUDED.name,body=EXCLUDED.body,position=EXCLUDED.position`,
   [tenantId,roomId,group.id,group.name,group.text,position])
 }
 return active.text
}
function validateSpeech(value,flow){
 // nonInsertable is read-only output; accept it so a client can echo the object back.
 const tour=flow==='tour'
 object(value,['route','audioAssetIds','playbackMode','nonInsertable',...(tour?['enabled','text']:[])],['route','audioAssetIds','playbackMode'])
 const route=choice(value.route,['tts','mp3'],'输出路线'),playbackMode=choice(value.playbackMode,['repeat-one','shuffle'],'播放方式')
 const limit=flow==='stationary'?MAX_ASSETS:50
 if(!Array.isArray(value.audioAssetIds)||value.audioAssetIds.length>limit)fail(400,`音频池最多选择 ${limit} 个文件`)
 const audioAssetIds=value.audioAssetIds.map(value=>id(value).toLowerCase())
 if(new Set(audioAssetIds).size!==audioAssetIds.length)fail(400,'音频池不能重复选择同一文件')
 if(flow==='tour'&&route==='mp3'&&!audioAssetIds.length)fail(400,'MP3 路线请至少选择一个音频；单曲循环播放列表第一首')
 if(tour){
  if(value.enabled!==undefined&&typeof value.enabled!=='boolean')fail(400,'巡游过渡开关必须为布尔值')
  const enabled=value.enabled??false,transitText=text(value.text??'','巡游过渡文案',4000,{empty:true})
  if(enabled&&route==='tts'&&!transitText.trim())fail(400,'启用 TTS 巡游过渡前请填写过渡文案')
  return {route,playbackMode,audioAssetIds,enabled,text:transitText}
 }
 return {route,playbackMode,audioAssetIds}
}
async function saveSpeech(tx,tenantId,roomId,flow,scene,speech){
 for(const assetId of [...speech.audioAssetIds].sort()){
  if(!(await tx.query('SELECT asset_id FROM room_audio_assets WHERE tenant_id=$1 AND room_id=$2 AND asset_id=$3 FOR KEY SHARE',[tenantId,roomId,assetId])).rows.length)fail(404,'未找到所选音频')
 }
 await tx.query(`INSERT INTO room_flow_routes(tenant_id,room_id,flow,scene,route,playback_mode) VALUES($1,$2,$3,$4,$5,$6)
  ON CONFLICT(tenant_id,room_id,flow,scene) DO UPDATE SET route=EXCLUDED.route,playback_mode=EXCLUDED.playback_mode`,[tenantId,roomId,flow,scene,speech.route,speech.playbackMode])
 await tx.query('DELETE FROM room_flow_audio WHERE tenant_id=$1 AND room_id=$2 AND flow=$3 AND scene=$4',[tenantId,roomId,flow,scene])
 for(const [position,assetId] of speech.audioAssetIds.entries())await tx.query('INSERT INTO room_flow_audio(tenant_id,room_id,flow,scene,asset_id,position) VALUES($1,$2,$3,$4,$5,$6)',[tenantId,roomId,flow,scene,assetId,position])
}
export async function registerPrograms(app){
 const own=(r,fn)=>app.database.withTenant(r.auth.tenantId,tx=>fn(tx,r.auth.tenantId))
 for(const admin of [false,true]){
  const path=admin?'/api/v1/admin/customers/:tenantId/sets/:roomId/program':'/api/v1/rooms/:roomId/program'
  app.get(path,async r=>{
   if(admin)await requirePlatformAdmin(app.database,r.auth.userId)
   const tenantId=admin?id(r.params.tenantId):r.auth.tenantId,roomId=id(r.params.roomId),eventType=admin?'admin.configuration_viewed':'configuration.viewed'
   await app.audit.prepare({tenantId,eventType})
   return app.database.withTenant(tenantId,async tx=>{
    if(admin)await requirePlatformAdmin(tx,r.auth.userId)
    const program=publicProgram(await getProgram(tx,tenantId,roomId))
    await app.audit.recordWithinTenant(tx,{tenantId,actorUserId:r.auth.userId,targetId:roomId,eventType,outcome:'success'})
    return {program}
   })
  })
  app.put(path,{bodyLimit:6*1024*1024},async r=>{
   object(r.body,['mode','stationaryText','stationaryGroups','activeStationaryGroupId','barrageKnowledge','barrageNamed','barrageReplyRules','barragePlaybackMode','stationarySpeech','tourTransitSpeech','revision','currentPassword'],['revision'])
   const rules=r.body.barrageReplyRules
   if(rules!==undefined){
    const fields=['intervalMinutes','limit','honorAbove','fanAbove']
    object(rules,fields,fields)
    for(const [key,min,max] of [['intervalMinutes',0,60],['limit',1,10],['honorAbove',0,100],['fanAbove',0,100]]){
     if((key==='honorAbove'||key==='fanAbove')&&rules[key]===null)continue
     if(!Number.isInteger(rules[key])||rules[key]<min||rules[key]>max)fail(400,'回复间隔、数量或等级超出可选范围')
    }
   }
   if(admin)await requirePlatformAdmin(app.database,r.auth.userId)
   const tenantId=admin?id(r.params.tenantId):r.auth.tenantId,roomId=id(r.params.roomId),eventType=admin?'admin.configuration_updated':'configuration.updated'
   if(r.body.barrageNamed!==undefined&&typeof r.body.barrageNamed!=='boolean')fail(400,'称呼设置必须为布尔值')
   const named=r.body.barrageNamed===undefined?undefined:r.body.barrageNamed
   const barragePlaybackMode=r.body.barragePlaybackMode===undefined?undefined:choice(r.body.barragePlaybackMode,['sequential','interrupt'],'弹幕播放方式')
   const stationary=r.body.stationaryText===undefined?undefined:text(r.body.stationaryText,'定点讲解资料',50000,{empty:true})
   const activeGroupId=r.body.activeStationaryGroupId===undefined?undefined:id(r.body.activeStationaryGroupId).toLowerCase()
   const mode=r.body.mode===undefined?undefined:choice(r.body.mode,['point','stationary'],'播报模式')
   const knowledge=r.body.barrageKnowledge===undefined?undefined:text(r.body.barrageKnowledge,'弹幕回答资料',50000,{empty:true})
   const stationarySpeech=r.body.stationarySpeech===undefined?null:validateSpeech(r.body.stationarySpeech,'stationary')
   const tourTransitSpeech=r.body.tourTransitSpeech===undefined?null:validateSpeech(r.body.tourTransitSpeech,'tour')
   await app.audit.prepare({tenantId,eventType})
   const result=await app.database.withTenant(tenantId,async tx=>{
    if(admin)await requirePlatformAdmin(tx,r.auth.userId,{lock:true})
    await tx.query('SELECT id FROM tenants WHERE id=$1 FOR SHARE',[tenantId])
    // Playback route and audio selection are customer-owned room content, not
    // permission to view or edit third-party model credentials.
    await requireSet(tx,tenantId,roomId,{lock:true})
    const before=await getProgram(tx,tenantId,roomId)
    checkProgramRevision(r.body.revision,before.revision)
    const nextSpeech=stationarySpeech??before.stationarySpeech
    const nextTourTransitSpeech=tourTransitSpeech??before.tourTransitSpeech
    if((barragePlaybackMode??before.barragePlaybackMode)==='interrupt'&&nextSpeech.route==='mp3'&&nextSpeech.audioAssetIds.length){
     const blocked=await tx.query(`SELECT a.name FROM audio_assets a WHERE a.tenant_id=$1 AND a.id=ANY($2::uuid[])
       AND (a.sentence_end_ms IS NULL OR jsonb_array_length(a.sentence_end_ms)=0)`,[tenantId,nextSpeech.audioAssetIds])
     if(blocked.rows.length)fail(409,`所选定点音频有 ${blocked.rows.length} 首没有可插入位置，无法启用打断式插播：${blocked.rows.map(row=>row.name).slice(0,3).join('、')}`)
    }
    const groups=r.body.stationaryGroups===undefined?undefined:validateStationaryGroups(r.body.stationaryGroups,before.stationaryGroups.length)
    if(knowledge!==undefined&&before.barrageKnowledgeSource!=='legacy')fail(409,'弹幕资料已改用文件，请通过文件上传入口更新')
    const activeId=activeGroupId??before.activeStationaryGroupId
    const activeText=await saveStationaryGroups(tx,tenantId,roomId,before,groups,activeId,stationary)
    await tx.query(`INSERT INTO room_programs(tenant_id,room_id,mode,stationary_text,barrage_knowledge,barrage_named,revision,active_stationary_group_id,barrage_playback_mode,tour_transit_enabled,tour_transit_text) VALUES($1,$2,$3,$4,$5,$8,$6,$10,$11,$12,$13)
     ON CONFLICT(tenant_id,room_id) DO UPDATE SET mode=EXCLUDED.mode,stationary_text=EXCLUDED.stationary_text,
     active_stationary_group_id=EXCLUDED.active_stationary_group_id,
     barrage_playback_mode=EXCLUDED.barrage_playback_mode,
     tour_transit_enabled=EXCLUDED.tour_transit_enabled,tour_transit_text=EXCLUDED.tour_transit_text,
     barrage_knowledge=CASE WHEN $7::boolean THEN EXCLUDED.barrage_knowledge ELSE room_programs.barrage_knowledge END,
     barrage_named=CASE WHEN $9::boolean THEN EXCLUDED.barrage_named ELSE room_programs.barrage_named END,revision=EXCLUDED.revision`,
     [tenantId,roomId,mode??before.mode,activeText,knowledge??'',before.revision+1,knowledge!==undefined,named??before.barrageNamed,named!==undefined,activeId,barragePlaybackMode??before.barragePlaybackMode,nextTourTransitSpeech.enabled,nextTourTransitSpeech.text])
    if(rules)await tx.query('UPDATE room_programs SET barrage_interval_minutes=$3,barrage_reply_limit=$4,barrage_honor_above=$5,barrage_fan_above=$6 WHERE tenant_id=$1 AND room_id=$2',
     [tenantId,roomId,rules.intervalMinutes,rules.limit,rules.honorAbove,rules.fanAbove])
    if(stationarySpeech)await saveSpeech(tx,tenantId,roomId,'stationary','speech',stationarySpeech)
    if(tourTransitSpeech)await saveSpeech(tx,tenantId,roomId,'tour','transit',tourTransitSpeech)
    const program=publicProgram(await getProgram(tx,tenantId,roomId))
    await app.audit.recordWithinTenant(tx,{tenantId,actorUserId:r.auth.userId,targetId:roomId,eventType,revision:program.revision,outcome:'success'})
    return {program}
   })
   const affects=programChangeScope(r.body)
   r.roomProgramAffects=affects
   app.onRoomProgramChanged?.({tenantId,roomId,affects})
   if(r.body.stationaryGroups)await app.robotRuntime?.refreshBoardPoints?.({tenantId,roomId})
   return result
  })
 }
 app.get('/api/v1/rooms/:roomId/prompt-status',async r=>own(r,async(tx,t)=>{
  await requireSet(tx,t,r.params.roomId)
  return {prompts:await Promise.all(Object.keys(PROMPTS).map(async k=>publicPromptStatus(await resolvePrompt(tx,t,k))))}
 }))
 // Customer and administrator editors share the same account policy and revision lock.
 for(const admin of [false,true]){
  const path=admin?'/api/v1/admin/customers/:tenantId/prompts':'/api/v1/prompts'
  app.get(path,async r=>{
   if(admin)await requirePlatformAdmin(app.database,r.auth.userId)
   const tenantId=admin?id(r.params.tenantId):r.auth.tenantId,eventType=admin?'admin.configuration_viewed':'configuration.viewed'
   await app.audit.prepare({tenantId,eventType})
   return app.database.withTenant(tenantId,async tx=>{
    if(admin)await requirePlatformAdmin(tx,r.auth.userId)
    if(!(await tx.query('SELECT id FROM tenants WHERE id=$1',[tenantId])).rows.length)fail(404,'未找到此账号')
    const prompts=await Promise.all(Object.keys(PROMPTS).map(k=>resolvePrompt(tx,tenantId,k)))
    await app.audit.recordWithinTenant(tx,{tenantId,actorUserId:r.auth.userId,targetId:tenantId,eventType,outcome:'success'})
    return {tenantId,prompts}
   })
  })
  app.put(path+'/:kind',async r=>{
   if(admin)await requirePlatformAdmin(app.database,r.auth.userId)
   const tenantId=admin?id(r.params.tenantId):r.auth.tenantId,kind=choice(r.params.kind,Object.keys(PROMPTS),'提示词用途')
   object(r.body,['mode','content','revision','currentPassword'],['mode','content','revision'])
   const mode=choice(r.body.mode,['default','custom'],'提示词模式'),content=mode==='custom'?text(r.body.content,'专属提示词',32000):''
   const eventType=admin?'admin.configuration_updated':'configuration.updated'
   await app.audit.prepare({tenantId,eventType})
   const result=await app.database.withTenant(tenantId,async tx=>{
    if(admin)await requirePlatformAdmin(tx,r.auth.userId,{lock:true})
    if(!(await tx.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE',[tenantId])).rows.length)fail(404,'未找到此账号')
    const before=await resolvePrompt(tx,tenantId,kind)
    if(!Number.isSafeInteger(r.body.revision)||r.body.revision!==before.revision)fail(409,'提示词已更新，请重新读取后再保存')
    if(before.revision>=Number.MAX_SAFE_INTEGER)fail(409,'版本上限，请联系平台')
    await tx.query(`INSERT INTO account_prompts(tenant_id,kind,mode,content,revision) VALUES($1,$2,$3,$4,$5)
     ON CONFLICT(tenant_id,kind) DO UPDATE SET mode=EXCLUDED.mode,content=EXCLUDED.content,revision=EXCLUDED.revision`,[tenantId,kind,mode,content,before.revision+1])
    await app.audit.recordWithinTenant(tx,{tenantId,actorUserId:r.auth.userId,targetId:tenantId,eventType,revision:before.revision+1,outcome:'success'})
    return {prompt:await resolvePrompt(tx,tenantId,kind)}
   })
   app.onAccountServiceChanged?.({tenantId})
   return result
  })
 }
}
