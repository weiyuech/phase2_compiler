import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {createDatabase} from '../server/db.js'
import {buildApp} from '../server/app.js'
import {createExtensions} from '../server/extensions.js'
import {createVault} from '../server/secrets.js'
import {PROMPTS} from '../server/prompt-policy.js'
const origin='http://127.0.0.1:4173'
async function setup(t){
 const db=await createDatabase();await db.migrate();const calls=[];let behavior=async()=>new Response(JSON.stringify({choices:[{message:{content:'事实改写'},finish_reason:'stop'}]}))
 const app=await buildApp({database:db,origin,extensionRoutes:createExtensions({vault:createVault(randomBytes(32)),fetchImpl:async(url,o)=>{calls.push(JSON.parse(o.body));return behavior(url,o)}})})
 t.after(async()=>{await app.close();await db.close()})
 const req=(u,method,url,payload)=>app.inject({method,url,payload,headers:{origin,'x-livecast-request':'1',...u?.headers}})
 async function user(name){const r=await req(null,'POST','/api/v1/auth/register',{name,email:name+'@example.test',password:'program-test-123'});assert.equal(r.statusCode,201);const v=r.json();return {...v,tenantId:v.user.tenantId,headers:{cookie:r.headers['set-cookie'].split(';')[0],'x-csrf-token':v.csrfToken}}}
 const a=await user('alice'),b=await user('bob'),admin=await user('staff')
 await db.transaction(async tx=>{await tx.query('RESET ROLE');await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)',[admin.user.id])})
 const room=async u=>(await req(u,'POST','/api/v1/rooms',{name:'直播间'})).json().room
 const ar=await room(a),br=await room(b),path=u=>`/api/v1/admin/customers/${u.tenantId}/prompts`
 return {db,app,req,a,b,admin,ar,br,path,room,calls,setBehavior:f=>behavior=f}
}
test('programs isolate accounts and rooms, persist both modes without points, reject stale writes, keep factual inputs separate',async t=>{
 const {db,req,a,b,ar,br}=await setup(t);const p=`/api/v1/rooms/${ar.id}/program`
 const initial=(await req(a,'GET',p)).json().program;assert.equal(initial.mode,'point')
 const r=await req(a,'PUT',p,{revision:initial.revision,mode:'stationary'});assert.equal(r.statusCode,200);assert.equal(r.json().program.stationaryText,'')
 assert.equal((await req(a,'GET',`/api/v1/rooms/${ar.id}/points`)).json().points.length,0)
 assert.equal((await req(b,'GET',p)).statusCode,404);assert.equal((await req(b,'PUT',p,{revision:initial.revision,stationaryText:'越权'})).statusCode,404)
 assert.equal((await req(a,'PUT',p,{revision:initial.revision,mode:'point'})).statusCode,409)
 const saved=(await req(a,'PUT',p,{revision:r.json().program.revision,stationaryText:'循环讲解事实',barrageKnowledge:'回答专用事实'})).json().program
 const toggled=(await req(a,'PUT',p,{revision:saved.revision,mode:'point'})).json().program
 assert.equal(toggled.stationaryText,'循环讲解事实');assert.equal(toggled.barrageKnowledgeSource,'legacy');assert.equal(toggled.hasLegacyBarrageKnowledge,true);assert.equal(toggled.barrageKnowledge,undefined)
 assert.equal((await db.withTenant(a.tenantId,tx=>tx.query('SELECT barrage_knowledge FROM room_programs WHERE room_id=$1',[ar.id]))).rows[0].barrage_knowledge,'回答专用事实')
 assert.equal((await req(b,'GET',`/api/v1/rooms/${br.id}/program`)).json().program.mode,'point')
 assert.deepEqual((await db.withTenant(b.tenantId,tx=>tx.query('SELECT * FROM room_programs WHERE room_id=$1',[ar.id]))).rows,[])
})
test('barrage playback preference defaults to sequential, persists per room, validates revisions and audits customer/admin saves',async t=>{
 const {db,req,a,b,admin,ar,br,room}=await setup(t)
 const p=`/api/v1/rooms/${ar.id}/program`,managed=`/api/v1/admin/customers/${a.tenantId}/sets/${ar.id}/program`
 const initial=(await req(a,'GET',p)).json().program
 assert.equal(initial.barragePlaybackMode,'sequential')
 for(const value of ['priority','',null,true])assert.equal((await req(a,'PUT',p,{revision:initial.revision,barragePlaybackMode:value})).statusCode,400)
 assert.equal((await req(b,'PUT',p,{revision:initial.revision,barragePlaybackMode:'interrupt'})).statusCode,404)
 const saved=await req(a,'PUT',p,{revision:initial.revision,barragePlaybackMode:'interrupt'})
 assert.equal(saved.statusCode,200,saved.body)
 assert.equal(saved.json().program.barragePlaybackMode,'interrupt')
 assert.equal(saved.json().program.revision,initial.revision+1)
 assert.equal((await req(a,'PUT',p,{revision:initial.revision,barragePlaybackMode:'sequential'})).statusCode,409)
 const legacy=(await req(a,'PUT',p,{revision:saved.json().program.revision,barrageNamed:false})).json().program
 assert.equal(legacy.barragePlaybackMode,'interrupt','older clients omitting the field preserve the preference')
 assert.equal((await req(admin,'GET',managed)).json().program.barragePlaybackMode,'interrupt')
 const reset=await req(admin,'PUT',managed,{revision:legacy.revision,barragePlaybackMode:'sequential'})
 assert.equal(reset.statusCode,200,reset.body)
 assert.equal((await req(a,'GET',p)).json().program.barragePlaybackMode,'sequential')
 const otherRoom=await room(a)
 assert.equal((await req(a,'GET',`/api/v1/rooms/${otherRoom.id}/program`)).json().program.barragePlaybackMode,'sequential')
 assert.equal((await req(b,'GET',`/api/v1/rooms/${br.id}/program`)).json().program.barragePlaybackMode,'sequential')
 const audit=(await db.withTenant(a.tenantId,tx=>tx.query("SELECT event_type,revision FROM security_audit_events WHERE target_id=$1 AND event_type IN ('configuration.updated','admin.configuration_updated') ORDER BY revision",[ar.id]))).rows
 assert.deepEqual(audit.map(row=>[row.event_type,Number(row.revision)]),[['configuration.updated',initial.revision+1],['configuration.updated',legacy.revision],['admin.configuration_updated',reset.json().program.revision]])
 assert.deepEqual((await db.withTenant(b.tenantId,tx=>tx.query('SELECT barrage_playback_mode FROM room_programs WHERE room_id=$1',[ar.id]))).rows,[])
})
test('customers edit account prompts with BYOK off; admin shares values/revisions and other tenants stay isolated',async t=>{
 const {db,app,req,a,b,admin,ar,path,room}=await setup(t)
 const own='/api/v1/prompts'
 assert.equal((await req(null,'GET',own)).statusCode,401)
 assert.equal((await req(null,'PUT',own+'/stationary',{mode:'custom',content:'forged',revision:0})).statusCode,401)
 assert.equal((await app.inject({method:'PUT',url:own+'/stationary',payload:{mode:'custom',content:'forged',revision:0},headers:{origin,'x-livecast-request':'1',cookie:a.headers.cookie}})).statusCode,403)
 assert.equal((await req(a,'GET',path(a))).statusCode,403)
 assert.equal((await req(a,'PUT',path(b)+'/stationary',{mode:'custom',content:'forged',revision:0})).statusCode,403)
 assert.equal((await req(a,'GET',`/api/v1/rooms/${ar.id}/service`)).json().byokEnabled,false)
 assert.equal((await req(a,'GET',`/api/v1/rooms/${ar.id}/configuration`)).statusCode,403)
 const initial=await req(a,'GET',own)
 assert.equal(initial.statusCode,200,initial.body);assert.equal(initial.json().tenantId,a.tenantId);assert.equal(initial.json().prompts.length,6)
 assert.deepEqual((await req(admin,'GET',path(a))).json().prompts,initial.json().prompts)
 assert.equal((await req(a,'PUT',own+'/stationary',{mode:'custom',content:'forged',revision:0,tenantId:b.tenantId})).statusCode,400)
 assert.equal((await req(a,'PUT',own+'/unknown',{mode:'custom',content:'forged',revision:0})).statusCode,400)
 assert.equal((await req(a,'PUT',own+'/stationary',{mode:'custom',content:'',revision:0})).statusCode,400)
 const updated=await req(a,'PUT',own+'/stationary',{mode:'custom',content:'客户A定点规则',revision:0})
 assert.equal(updated.statusCode,200,updated.body);assert.equal(updated.json().prompt.revision,1)
 assert.deepEqual((await req(admin,'GET',path(a))).json().prompts.find(p=>p.kind==='stationary'),updated.json().prompt)
 for(const [actor,url] of [[a,own],[admin,path(a)]])assert.equal((await req(actor,'PUT',url+'/stationary',{mode:'custom',content:'stale',revision:0})).statusCode,409)
 const spoofed=(await req(b,'GET',own+'?tenantId='+a.tenantId)).json()
 assert.equal(spoofed.tenantId,b.tenantId);assert.equal(spoofed.prompts.find(p=>p.kind==='stationary').mode,'default')
 const future=await room(a)
 for(const r of [ar,future]){
  const status=await req(a,'GET',`/api/v1/rooms/${r.id}/prompt-status`)
  assert.equal(status.json().prompts.find(x=>x.kind==='stationary').mode,'custom');assert.ok(!status.body.includes('客户A定点规则'))
 }
 assert.equal((await req(b,'GET',`/api/v1/rooms/${ar.id}/prompt-status`)).statusCode,404)
 assert.equal((await req(admin,'GET',path(b))).json().prompts.find(x=>x.kind==='stationary').mode,'default')
 await req(admin,'PUT',`/api/v1/admin/customers/${a.tenantId}/service-access`,{byokEnabled:true})
 const profile={provider:'doubao',model:'fixture',voice:''}
 assert.equal((await req(a,'PUT',`/api/v1/rooms/${ar.id}/configuration/cruise`,{profile,credentials:{doubaoKey:'private-model-credential'},revision:1})).statusCode,200)
 for(const forged of [{customPrompt:'hack'},{promptMode:'custom'},{styleRequirement:'hack'}])assert.equal((await req(a,'PUT',`/api/v1/rooms/${ar.id}/configuration/cruise`,{profile:{...profile,...forged},revision:2})).statusCode,403)
 const profiles=await req(a,'GET',`/api/v1/rooms/${ar.id}/profiles`)
 assert.ok(!profiles.body.includes('customPrompt'));assert.ok(!profiles.body.includes('客户A定点规则'));assert.ok(!profiles.body.includes('private-model-credential'))
 assert.equal((await req(b,'GET',`/api/v1/rooms/${ar.id}/profiles`)).statusCode,404)
 assert.ok(!(await req(a,'GET',own)).body.includes('private-model-credential'))
 const reset=await req(admin,'PUT',path(a)+'/stationary',{mode:'default',content:'ignored',revision:1})
 assert.equal(reset.json().prompt.content,PROMPTS.stationary.content)
 assert.deepEqual((await req(a,'GET',own)).json().prompts.find(p=>p.kind==='stationary'),reset.json().prompt)
 const ownAdmin=await req(admin,'PUT',own+'/point',{mode:'custom',content:'内部账号规则',revision:0})
 assert.equal(ownAdmin.statusCode,200)
 assert.deepEqual((await req(admin,'GET',path(admin))).json().prompts.find(p=>p.kind==='point'),ownAdmin.json().prompt)
 const audit=await req(a,'GET','/api/v1/security-audit?category=configuration')
 assert.equal(audit.statusCode,200,audit.body)
 assert.ok(audit.json().events.some(e=>e.event_type==='configuration.viewed'&&e.target_id===a.tenantId))
 assert.ok(audit.json().events.some(e=>e.event_type==='configuration.updated'&&e.target_id===a.tenantId&&Number(e.revision)===1))
 const managedAudit=await req(admin,'GET',`/api/v1/admin/customers/${a.tenantId}/security-audit?category=administration`)
 assert.equal(managedAudit.statusCode,200,managedAudit.body)
 assert.ok(managedAudit.json().events.some(e=>e.event_type==='admin.configuration_updated'&&e.target_id===a.tenantId&&Number(e.revision)===2))
 const rows=(await db.withTenant(a.tenantId,tx=>tx.query('SELECT * FROM security_audit_events'))).rows
 for(const value of ['客户A定点规则','private-model-credential','ignored'])assert.ok(!JSON.stringify(rows).includes(value))
 await assert.rejects(db.withTenant(a.tenantId,tx=>tx.query('DELETE FROM prompt_audit')),/permission denied/)
 assert.deepEqual((await db.withTenant(b.tenantId,tx=>tx.query('SELECT * FROM account_prompts WHERE tenant_id=$1',[a.tenantId]))).rows,[])
})
test('point and stationary select distinct platform prompts and inputs; empty stationary never calls model; mode and prompt changes cancel late results',async t=>{
 const {req,a,admin,ar,path,calls,setBehavior}=await setup(t);const base=`/api/v1/rooms/${ar.id}`
 await req(admin,'PUT',`/api/v1/admin/customers/${a.tenantId}/service-access`,{byokEnabled:true})
 assert.equal((await req(a,'PUT',base+'/configuration/cruise',{revision:1,profile:{provider:'doubao',model:'fixture',voice:''},credentials:{doubaoKey:'fixture-secret'}})).statusCode,200)
 const point=(await req(a,'POST',base+'/points',{name:'点位',body:'点位原文'})).json().point
 assert.equal((await req(a,'POST',base+`/points/${point.id}/rewrite`,{})).statusCode,200);assert.equal(calls.at(-1).messages[0].content,PROMPTS.point.content)
 let program=(await req(a,'GET',base+'/program')).json().program
 program=(await req(a,'PUT',base+'/program',{revision:program.revision,mode:'stationary'})).json().program
 const count=calls.length;assert.equal((await req(a,'POST',base+'/stationary/rewrite',{})).statusCode,409);assert.equal(calls.length,count)
 assert.equal((await req(a,'POST',base+`/points/${point.id}/rewrite`,{})).statusCode,409)
 program=(await req(a,'PUT',base+'/program',{revision:program.revision,stationaryText:'定点原文',barrageKnowledge:'不能混进定点讲解'})).json().program
 assert.equal((await req(a,'POST',base+'/stationary/rewrite',{})).statusCode,200);assert.equal(calls.at(-1).messages[0].content,PROMPTS.stationary.content);assert.ok(calls.at(-1).messages[1].content.includes('定点原文'));assert.ok(!JSON.stringify(calls.at(-1)).includes('不能混进定点讲解'))
 assert.equal((await req(a,'PUT','/api/v1/prompts/stationary',{mode:'custom',content:'客户保存的实际改写规则',revision:0})).statusCode,200)
 assert.equal((await req(a,'POST',base+'/stationary/rewrite',{})).statusCode,200)
 assert.equal(calls.at(-1).messages[0].content,'客户保存的实际改写规则')
 let promptRevision=1
 for(const change of ['customer-prompt','admin-prompt','mode']){
  let started,finish;const entered=new Promise(r=>started=r);setBehavior(()=>{started();return new Promise(r=>finish=r)})
  const pending=req(a,'POST',base+'/stationary/rewrite',{});await entered
  if(change!=='mode')assert.equal((await req(change==='customer-prompt'?a:admin,'PUT',(change==='customer-prompt'?'/api/v1/prompts':path(a))+'/stationary',{mode:'custom',content:'新规则'+change,revision:promptRevision++})).statusCode,200)
  else await req(a,'PUT',base+'/program',{revision:program.revision,mode:'point'})
  finish(new Response(JSON.stringify({choices:[{message:{content:'不应交付的旧结果'}}]})))
  const result=await pending;assert.equal(result.statusCode,422);assert.ok(!result.body.includes('不应交付的旧结果'))
 }
})

test('barrage edits preserve pending point and stationary rewrites while stationary edits cancel their own rewrite',async t=>{
 const {req,a,admin,ar,setBehavior}=await setup(t),base=`/api/v1/rooms/${ar.id}`
 assert.equal((await req(admin,'PUT',`/api/v1/admin/customers/${a.tenantId}/service-access`,{byokEnabled:true})).statusCode,200)
 assert.equal((await req(a,'PUT',base+'/configuration/cruise',{revision:1,profile:{provider:'doubao',model:'fixture',voice:''},credentials:{doubaoKey:'fixture-secret'}})).statusCode,200)
 const created=await req(a,'POST',base+'/points',{name:'点位',body:'点位原文'})
 assert.equal(created.statusCode,201,created.body)
 const point=created.json().point
 for(const [source,change,expected] of [
  ['stationary',{barrageNamed:false},200],
  ['point',{barrageNamed:true},200],
  ['stationary',{stationaryText:'更新后的定点事实'},422],
 ]){
  const before=(await req(a,'GET',base+'/program')).json().program
  const saved=await req(a,'PUT',base+'/program',{revision:before.revision,mode:source,stationaryText:'定点原文'})
  assert.equal(saved.statusCode,200,saved.body)
  let started,finish
  const entered=new Promise(resolve=>started=resolve)
  setBehavior(()=>{started();return new Promise(resolve=>finish=resolve)})
  const rewrite=req(a,'POST',base+(source==='point'?`/points/${point.id}/rewrite`:'/stationary/rewrite'),{})
  await entered
  const changed=await req(a,'PUT',base+'/program',{revision:saved.json().program.revision,...change})
  assert.equal(changed.statusCode,200,changed.body)
  finish(new Response(JSON.stringify({choices:[{message:{content:'事实改写'},finish_reason:'stop'}]})))
  const result=await rewrite
  assert.equal(result.statusCode,expected,`${source} rewrite after ${Object.keys(change)[0]} edit: ${result.body}`)
  if(expected===200)assert.equal(result.json().text,'事实改写')
  else assert.ok(!result.body.includes('事实改写'))
 }
})
