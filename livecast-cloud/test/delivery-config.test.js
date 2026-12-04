import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {createDatabase} from '../server/db.js'
import {buildApp} from '../server/app.js'
import {createExtensions} from '../server/extensions.js'
import {createVault,setSecretScope} from '../server/secrets.js'
const password='delivery-password-123'
const profile={provider:'doubao',model:'test-model',voice:'test-voice',fallbackProvider:'none',connectionOptions:{ttsCluster:'volcano_icl',ttsResourceId:'seed-icl-1.0',ttsTimeoutMs:45000,llmTimeoutMs:12000,llmMaxTokens:500}}
async function setup(t){
 const db=await createDatabase();await db.migrate();const calls=[];let impl=async()=>new Response(JSON.stringify({choices:[{message:{content:'事实改写'}}]}))
 const vault=createVault(randomBytes(32))
 const app=await buildApp({database:db,extensionRoutes:createExtensions({vault,fetchImpl:(url,o)=>{calls.push({key:o.headers.Authorization,body:JSON.parse(o.body)});return impl(url,o)}})});t.after(async()=>{await app.close();await db.close()})
 const req=(u,method,url,payload)=>app.inject({method,url,payload,headers:{origin:'http://127.0.0.1:4173','x-livecast-request':'1',...u?.headers}})
 async function user(name){const r=await req(null,'POST','/api/v1/auth/register',{name,email:name+'@example.test',password});const v=r.json();return {id:v.user.id,tenantId:v.user.tenantId,headers:{cookie:r.headers['set-cookie'].split(';')[0],'x-csrf-token':v.csrfToken}}}
 const admin=await user('staff'),a=await user('alice'),b=await user('bob');await db.transaction(async tx=>{await tx.query('RESET ROLE');await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)',[admin.id])})
 const room=async u=>(await req(u,'POST','/api/v1/rooms',{name:'房间'})).json().room,ar=await room(a),br=await room(b)
 const base=(u,r)=>`/api/v1/admin/customers/${u.tenantId}/sets/${r.id}`
 const save=(u,r,revision=0,key='room-key',actor=admin)=>req(actor,'PUT',(actor===admin?base(u,r):`/api/v1/rooms/${r.id}`)+'/configuration/cruise',{revision,profile,credentials:{doubaoKey:key,ttsKey:'private-token'}})
 const grant=enabled=>req(admin,'PUT',`/api/v1/admin/customers/${a.tenantId}/service-access`,{byokEnabled:enabled})
 const url=`/api/v1/rooms/${ar.id}`,point=(await req(a,'POST',url+'/points',{name:'点',body:'原始事实'})).json().point
 return {app,db,vault,req,admin,a,b,ar,br,room,base,save,grant,url,calls,rewrite:()=>req(a,'POST',url+`/points/${point.id}/rewrite`,{}),setImpl:v=>impl=v}
}
test('admin and authorized customer share one encrypted room configuration and reject stale, foreign and source writes',async t=>{
 const {db,req,admin,a,b,ar,br,base,save,grant,url}=await setup(t)
 const saved=await save(a,ar);assert.equal(saved.statusCode,200,saved.body);assert.ok(!saved.body.includes('room-key'))
 const exportResult=await req(a,'POST','/api/v1/export',{})
 assert.equal(exportResult.statusCode,200,exportResult.body)
 assert.equal(exportResult.json().profiles.find(profile=>profile.roomId===ar.id&&profile.kind==='cruise').model,'test-model')
 assert.ok(!exportResult.body.includes('room-key'))
 assert.equal((await req(a,'GET',url+'/configuration')).statusCode,403)
 await grant(true)
 const customer=(await req(a,'GET',url+'/configuration')).json(),operator=(await req(admin,'GET',base(a,ar)+'/configuration')).json()
 assert.deepEqual(customer.groups,operator.groups);assert.equal(customer.groups[0].configured.ttsKey,false)
 assert.equal(customer.groups[0].revision,2);assert.ok(customer.groups.every(group=>group.model===''&&!group.ready))
 assert.equal((await save(a,ar,2,'customer-key',a)).statusCode,200)
 assert.equal((await save(a,ar,1)).statusCode,409)
 assert.equal((await req(admin,'GET',base(a,ar)+'/configuration')).json().groups[0].revision,3)
 assert.equal((await req(a,'GET',base(a,ar)+'/configuration')).statusCode,403)
 assert.equal((await req(admin,'GET',base(a,br)+'/configuration')).statusCode,404)
 assert.equal((await req(admin,'GET',base(b,br)+'/configuration')).json().groups[0].model,'')
 assert.equal((await req(a,'GET',url+'/configuration?source=managed')).statusCode,400)
 assert.equal((await req(a,'PUT',url+'/configuration/cruise',{source:'byok',revision:2,profile})).statusCode,400)
 for(const path of ['/connection-source','/profiles/cruise','/profiles/cruise/credentials'])assert.equal((await req(a,'PUT',url+path,{})).statusCode,410)
 assert.deepEqual((await db.withTenant(a.tenantId,tx=>tx.query('SELECT * FROM managed_room_profiles'))).rows,[])
 const row=(await db.withTenant(a.tenantId,tx=>tx.query("SELECT credentials_encrypted FROM room_speech_profiles WHERE room_id=$1 AND kind='cruise'",[ar.id]))).rows[0]
 assert.ok(!row.credentials_encrypted.includes('customer-key'))
 assert.equal((await req(a,'GET','/api/v1/export')).statusCode,410)
})
test('customer config permission gates read/edit but leaves simulations, canonical runtime and administrator access running',async t=>{
 const {req,admin,a,ar,base,save,grant,url,calls,rewrite}=await setup(t)
 await save(a,ar);await grant(true);await save(a,ar,2,'customer-key',a)
 assert.equal((await rewrite()).statusCode,200);assert.equal(calls.at(-1).key,'Bearer customer-key')
 await grant(false)
 assert.equal((await rewrite()).statusCode,200);assert.equal(calls.at(-1).key,'Bearer customer-key')
 assert.equal((await req(a,'GET',url+'/configuration')).statusCode,403)
 assert.equal((await save(a,ar,3,'denied',a)).statusCode,403)
 assert.equal((await req(a,'GET',url+'/function-tests')).statusCode,200)
 assert.equal((await req(a,'POST',url+'/function-tests',{simulation:true,workflow:'manual',text:'test'})).statusCode,200)
 assert.equal((await req(admin,'GET',base(a,ar)+'/configuration')).statusCode,200)
 assert.equal((await save(a,ar,3,'operator-key')).statusCode,200)
 const service=(await req(a,'GET',url+'/service')).json()
 assert.equal(service.byokEnabled,false);assert.equal(service.source,undefined);assert.equal(service.blocked,undefined)
})
test('authenticated configuration save and reveal need no second password and remain scoped, audited and never exported',async t=>{
 const {db,req,admin,a,b,ar,base,save,grant,url}=await setup(t)
 assert.equal((await req(null,'PUT',base(a,ar)+'/configuration/cruise',{revision:0,profile})).statusCode,401)
 await grant(true);await save(a,ar,1)
 for(const [actor,path] of [[a,url],[admin,base(a,ar)]]){
  const ordinary=await req(actor,'GET',path+'/configuration');assert.ok(!ordinary.body.includes('room-key'))
  const revealed=await req(actor,'POST',path+'/configuration/cruise/reveal',{})
  assert.equal(revealed.statusCode,200,revealed.body);assert.equal(revealed.json().credentials.doubaoKey,'room-key');assert.equal(revealed.headers['cache-control'],'no-store')
 }
 assert.equal((await req(b,'POST',url+'/configuration/cruise/reveal',{})).statusCode,404)
 await grant(false);assert.equal((await req(a,'POST',url+'/configuration/cruise/reveal',{})).statusCode,403)
 const events=(await db.withTenant(a.tenantId,tx=>tx.query('SELECT * FROM security_audit_events'))).rows
 assert.ok(events.some(e=>e.event_type==='credential.revealed'));assert.ok(events.some(e=>e.event_type==='admin.credential_revealed'))
 assert.ok(!JSON.stringify(events).includes('room-key'));assert.ok(!JSON.stringify(events).includes(password))
 assert.ok(!events.some(e=>e.event_type==='auth.reauthentication'))
})
test('grant reset and configuration changes cancel in-flight generation; revocation preserves runtime',async t=>{
 const {a,ar,save,grant,rewrite,setImpl}=await setup(t);await save(a,ar)
 let entered,finish;let started=new Promise(r=>entered=r);setImpl(()=>{entered();return new Promise(r=>finish=r)})
 let pending=rewrite();await started;await grant(true);finish(new Response(JSON.stringify({choices:[{message:{content:'pre-grant-result'}}]})))
 let result=await pending;assert.equal(result.statusCode,422);assert.ok(!result.body.includes('pre-grant-result'))
 assert.equal((await save(a,ar,2,'customer-key')).statusCode,200)
 started=new Promise(r=>entered=r);pending=rewrite();await started;await grant(false)
 finish(new Response(JSON.stringify({choices:[{message:{content:'valid-result'}}]})))
 assert.equal((await pending).statusCode,200)
 started=new Promise(r=>entered=r);pending=rewrite();await started;assert.equal((await save(a,ar,3,'changed-key')).statusCode,200)
 finish(new Response(JSON.stringify({choices:[{message:{content:'stale-result'}}]})))
 result=await pending;assert.equal(result.statusCode,422);assert.ok(!result.body.includes('stale-result'))
})
test('audit failure rolls back a configuration change and prevents raw credential release',async t=>{
 const {app,req,admin,a,ar,base,save}=await setup(t);await save(a,ar)
 const original=app.audit.recordWithinTenant;app.audit.recordWithinTenant=async()=>{throw new Error('audit unavailable')}
 try{
  assert.equal((await save(a,ar,1,'must-not-save')).statusCode,500)
  const reveal=await req(admin,'POST',base(a,ar)+'/configuration/cruise/reveal',{});assert.equal(reveal.statusCode,500);assert.ok(!reveal.body.includes('room-key'))
 }finally{app.audit.recordWithinTenant=original}
 assert.equal((await req(admin,'GET',base(a,ar)+'/configuration')).json().groups[0].revision,1)
})
test('grant atomically clears every room service group without exposing secrets and audit failure rolls it all back',async t=>{
 const {app,db,req,admin,a,b,ar,br,room,base,save,grant,url}=await setup(t)
 const second=await room(a),kinds=['cruise','transit','barrage']
 for(const target of [ar,second])for(const kind of kinds){
  const response=await req(admin,'PUT',base(a,target)+'/configuration/'+kind,{revision:0,
   profile:{...profile,provider:'qwen',fallbackProvider:'deepseek',fallbackModel:'fallback-model',deepseekPlatform:'ark'},
   credentials:{qwenKey:'retired-private-key',ttsKey:'retired-tts-key'}})
  assert.equal(response.statusCode,200,response.body)
 }
 await save(b,br,0,'foreign-private-key')
 const rows=()=>db.withTenant(a.tenantId,async tx=>(await tx.query('SELECT * FROM room_speech_profiles ORDER BY room_id,kind')).rows)
 const before=await rows()
 const original=app.audit.recordWithinTenant
 app.audit.recordWithinTenant=async function(tx,event){
  if(event.eventType==='account.client_config_permission_changed')throw new Error('audit unavailable')
  return original.call(this,tx,event)
 }
 try{
  const failed=await grant(true);assert.equal(failed.statusCode,500)
  assert.ok(!failed.body.includes('retired-private-key'));assert.ok(!failed.body.includes('retired-tts-key'))
 }finally{app.audit.recordWithinTenant=original}
 assert.deepEqual(await rows(),before)
 assert.equal((await req(a,'GET',url+'/service')).json().byokEnabled,false)
 assert.equal((await req(a,'GET',url+'/configuration')).statusCode,403)
 assert.equal((await db.withTenant(a.tenantId,tx=>tx.query("SELECT * FROM security_audit_events WHERE event_type='account.client_config_permission_changed'"))).rows.length,0)
 const granted=await grant(true);assert.equal(granted.statusCode,200,granted.body)
 const reset=await rows();assert.equal(reset.length,6)
 for(const row of reset){
  assert.equal(Number(row.revision),Number(before.find(old=>old.room_id===row.room_id&&old.kind===row.kind).revision)+1)
  assert.equal(row.credentials_encrypted,null);assert.equal(row.provider,'doubao')
  assert.equal(row.model,'');assert.equal(row.voice,'');assert.equal(row.fallback_provider,'none')
  assert.equal(row.fallback_model,'');assert.equal(row.deepseek_platform,'official')
  assert.deepEqual(row.connection_options,{ttsCluster:'volcano_tts',ttsResourceId:'seed-tts-1.0',ttsTimeoutMs:30000,llmTimeoutMs:8000,llmMaxTokens:4096})
 }
 for(const target of [ar,second])for(const kind of kinds){
  const revealed=await req(a,'POST',`/api/v1/rooms/${target.id}/configuration/${kind}/reveal`,{})
  assert.equal(revealed.statusCode,200,revealed.body);assert.deepEqual(revealed.json().credentials,{})
 }
 const exported=await req(a,'POST','/api/v1/export',{})
 const events=(await db.withTenant(a.tenantId,tx=>tx.query('SELECT * FROM security_audit_events'))).rows
 for(const body of [granted.body,exported.body,JSON.stringify(events)]){
  assert.ok(!body.includes('retired-private-key'));assert.ok(!body.includes('retired-tts-key'))
 }
 assert.equal((await req(admin,'POST',base(b,br)+'/configuration/cruise/reveal',{})).json().credentials.doubaoKey,'foreign-private-key')
 assert.equal((await save(a,ar,2,'new-customer-key',a)).statusCode,200)
 const configured=await rows()
 assert.equal((await grant(true)).json().service.revision,1);assert.deepEqual(await rows(),configured)
 assert.equal((await grant(false)).json().service.revision,2);assert.deepEqual(await rows(),configured)
})
test('migration preserves pre-existing BYOK use and credentials without copying them to operator configuration',async()=>{
 const {PGlite}=await import('@electric-sql/pglite'),{readFile}=await import('node:fs/promises'),{randomUUID}=await import('node:crypto');const db=await PGlite.create()
 try{
  for(const n of ['001_foundation','002_profiles','003_assets','004_set_settings','005_account_service_access','006_program_prompts'])await db.exec(await readFile(new URL(`../migrations/${n}.sql`,import.meta.url),'utf8'))
  const tenant=randomUUID(),room=randomUUID();await db.query('INSERT INTO tenants(id,name) VALUES($1,$2)',[tenant,'migration'])
  await db.query('INSERT INTO rooms(id,tenant_id,name) VALUES($1,$2,$3)',[room,tenant,'existing'])
  await db.query('INSERT INTO account_service_access(tenant_id,byok_enabled) VALUES($1,true)',[tenant])
  await db.query("INSERT INTO room_speech_profiles(tenant_id,room_id,kind,credentials_encrypted) VALUES($1,$2,'cruise','existing-ciphertext')",[tenant,room])
  await db.exec(await readFile(new URL('../migrations/007_delivery_configuration.sql',import.meta.url),'utf8'))
  assert.equal((await db.query('SELECT source FROM room_service_selection')).rows[0].source,'byok')
  assert.equal((await db.query('SELECT credentials_encrypted FROM room_speech_profiles')).rows[0].credentials_encrypted,'existing-ciphertext')
  assert.equal((await db.query('SELECT * FROM managed_room_profiles')).rows.length,0)
 }finally{await db.close()}
})

test('cloud TTS keeps historical credentials inert and hidden; writes allow only supported API keys',async t=>{
 const {db,vault,req,admin,a,ar,base,save,grant,url}=await setup(t);await save(a,ar);await grant(true)
 const scope=setSecretScope(ar.id,'cruise'),historical={doubaoKey:'fixture-model-key',ttsAppId:'fixture-app',ttsAccessToken:'fixture-access'}
 const envelope=vault.seal(historical,a.tenantId,scope)
 await db.withTenant(a.tenantId,tx=>tx.query("UPDATE room_speech_profiles SET credentials_encrypted=$1,connection_options=$2 WHERE room_id=$3 AND kind='cruise'",[envelope,JSON.stringify({ttsAuthMode:'legacy'}),ar.id]))
 const configuration=await req(a,'GET',url+'/configuration')
 assert.equal(configuration.json().groups[0].connectionOptions.ttsAuthMode,undefined);assert.equal(configuration.json().groups[0].configured.ttsKey,false)
 const revealed=await req(admin,'POST',base(a,ar)+'/configuration/cruise/reveal',{})
 assert.equal(revealed.json().credentials.ttsAppId,undefined);assert.equal(revealed.json().credentials.ttsAccessToken,undefined)
 for(const field of ['ttsAppId','ttsAccessToken'])assert.equal((await req(a,'PUT',url+'/configuration/cruise',{revision:2,profile,credentials:{[field]:'replacement'}})).statusCode,400)
 assert.equal((await req(a,'PUT',url+'/configuration/cruise',{revision:2,profile:{...profile,connectionOptions:{ttsAuthMode:'legacy'}}})).statusCode,400)
 const saved=await req(a,'PUT',url+'/configuration/cruise',{revision:2,profile,credentials:{ttsKey:'new-api-key'}});assert.equal(saved.statusCode,200,saved.body)
 const row=(await db.withTenant(a.tenantId,tx=>tx.query("SELECT credentials_encrypted FROM room_speech_profiles WHERE room_id=$1 AND kind='cruise'",[ar.id]))).rows[0]
 assert.deepEqual(vault.open(row.credentials_encrypted,a.tenantId,scope),{...historical,ttsKey:'new-api-key'})
})


test('single-key clearing needs no fresh password but retains authorization, revisions, isolation and audit rollback',async t=>{
 const {app,db,vault,req,admin,a,b,ar,br,base,save,grant,url}=await setup(t)
 await save(b,br,0,'foreign-key')
 const suffix='/configuration/cruise/credentials/doubaoKey'
 assert.equal((await req(a,'DELETE',url+suffix,{revision:2})).statusCode,403)
 assert.equal((await req(a,'DELETE',base(a,ar)+suffix,{revision:2})).statusCode,403)
 assert.equal((await req(b,'DELETE',url+suffix,{revision:2})).statusCode,404)
 assert.equal((await req(admin,'DELETE',base(a,br)+suffix,{revision:2})).statusCode,404)
 await grant(true);await save(a,ar,1)
 assert.equal((await req(a,'DELETE',url+suffix,{})).statusCode,400)
 assert.equal((await req(a,'DELETE',url+suffix,{revision:2,credentials:{ttsKey:''}})).statusCode,400)
 assert.equal((await req(a,'DELETE',url+'/configuration/cruise/credentials/ttsAccessToken',{revision:2})).statusCode,400)
 const missingCsrf=await app.inject({method:'DELETE',url:url+suffix,payload:{revision:2},headers:{origin:'http://127.0.0.1:4173','x-livecast-request':'1',cookie:a.headers.cookie}})
 assert.equal(missingCsrf.statusCode,403)
 const foreignOrigin=await app.inject({method:'DELETE',url:url+suffix,payload:{revision:2},headers:{...a.headers,origin:'https://foreign.example','x-livecast-request':'1'}})
 assert.equal(foreignOrigin.statusCode,403)
 const cleared=await req(a,'DELETE',url+suffix,{revision:2})
 assert.equal(cleared.statusCode,200,cleared.body);assert.equal(cleared.headers['cache-control'],'no-store')
 assert.equal(cleared.json().revision,3);assert.equal(cleared.json().configured.doubaoKey,false);assert.equal(cleared.json().configured.ttsKey,true)
 assert.ok(!cleared.body.includes('room-key'));assert.ok(!cleared.body.includes('private-token'))
 const readRow=()=>db.withTenant(a.tenantId,async tx=>(await tx.query("SELECT * FROM room_speech_profiles WHERE room_id=$1 AND kind='cruise'",[ar.id])).rows[0])
 let row=await readRow();assert.deepEqual(vault.open(row.credentials_encrypted,a.tenantId,setSecretScope(ar.id,'cruise')),{ttsKey:'private-token'})
 assert.equal(row.model,profile.model);assert.equal(row.voice,profile.voice);assert.deepEqual(row.connection_options,profile.connectionOptions)
 assert.equal((await req(a,'DELETE',url+suffix,{revision:2})).statusCode,409)
 const foreign=await db.withTenant(b.tenantId,async tx=>(await tx.query("SELECT credentials_encrypted FROM room_speech_profiles WHERE room_id=$1 AND kind='cruise'",[br.id])).rows[0])
 assert.equal(vault.open(foreign.credentials_encrypted,b.tenantId,setSecretScope(br.id,'cruise')).doubaoKey,'foreign-key')
 const original=app.audit.recordWithinTenant;app.audit.recordWithinTenant=async()=>{throw new Error('audit unavailable')}
 try{assert.equal((await req(admin,'DELETE',base(a,ar)+'/configuration/cruise/credentials/ttsKey',{revision:3})).statusCode,500)}finally{app.audit.recordWithinTenant=original}
 row=await readRow();assert.equal(Number(row.revision),3);assert.equal(vault.open(row.credentials_encrypted,a.tenantId,setSecretScope(ar.id,'cruise')).ttsKey,'private-token')
 await grant(false)
 assert.equal((await req(a,'DELETE',url+'/configuration/cruise/credentials/ttsKey',{revision:3})).statusCode,403)
 const last=await req(admin,'DELETE',base(a,ar)+'/configuration/cruise/credentials/ttsKey',{revision:3})
 assert.equal(last.statusCode,200,last.body);assert.equal(last.json().revision,4)
 row=await readRow();assert.equal(row.credentials_encrypted,null);assert.equal(row.model,profile.model)
 const events=(await db.withTenant(a.tenantId,tx=>tx.query("SELECT * FROM security_audit_events WHERE event_type IN ('configuration.updated','admin.configuration_updated')"))).rows
 assert.ok(events.some(e=>e.event_type==='configuration.updated'));assert.ok(events.some(e=>e.event_type==='admin.configuration_updated'))
 assert.ok(!JSON.stringify(events).includes('room-key'));assert.ok(!JSON.stringify(events).includes('private-token'))
})

test('clearing a key cancels generation using the removed credential',async t=>{
 const {req,admin,a,ar,base,save,rewrite,setImpl}=await setup(t);await save(a,ar)
 let entered,finish;const started=new Promise(resolve=>entered=resolve)
 setImpl(()=>{entered();return new Promise(resolve=>finish=resolve)})
 const pending=rewrite();await started
 const cleared=await req(admin,'DELETE',base(a,ar)+'/configuration/cruise/credentials/doubaoKey',{revision:1})
 assert.equal(cleared.statusCode,200,cleared.body)
 finish(new Response(JSON.stringify({choices:[{message:{content:'stale-cleared-key-result'}}]})))
 const result=await pending;assert.equal(result.statusCode,422);assert.ok(!result.body.includes('stale-cleared-key-result'))
})
