import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID,randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { createDatabase } from '../server/db.js'
import { buildApp } from '../server/app.js'
import { createExtensions } from '../server/extensions.js'
import { createVault } from '../server/secrets.js'
const origin='http://127.0.0.1:4173',password='sets-test-password-123'
const profile={provider:'qwen',model:'fixture-model',voice:'fixture-voice',fallbackProvider:'deepseek',fallbackModel:'fixture-fallback',deepseekPlatform:'official'}
async function setup(t){const database=await createDatabase();await database.migrate();const app=await buildApp({database,origin,extensionRoutes:createExtensions({vault:createVault(randomBytes(32))})});t.after(async()=>{await app.close();await database.close()});return {database,app}}
const call=(app,user,method,url,payload)=>app.inject({method,url,payload,headers:{origin,'x-livecast-request':'1',...user?.headers}})
async function signup(app,database,name){const result=await call(app,null,'POST','/api/v1/auth/register',{name,email:name+'@example.test',password});assert.equal(result.statusCode,201,result.body);const user=result.json().user;return {user,tenantId:user.tenantId,headers:{cookie:result.headers['set-cookie'].split(';')[0],'x-csrf-token':result.json().csrfToken}}}
async function room(app,user,name){const result=await call(app,user,'POST','/api/v1/rooms',{name});assert.equal(result.statusCode,201,result.body);return result.json().room}
const grant=(app,admin,user,byokEnabled)=>call(app,admin,'PUT',`/api/v1/admin/customers/${user.tenantId}/service-access`,{byokEnabled})
const grantAdmin=(database,user)=>database.transaction(async tx=>{await tx.query('RESET ROLE');await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)',[user.user.id])})
const save=(app,user,set,fields=profile,revision=0)=>call(app,user,'PUT',`/api/v1/rooms/${set.id}/configuration/cruise`,{profile:fields,revision})
test('new rooms have one configuration; customer gate is server-enforced and old write routes are retired',async t=>{
 const {app,database}=await setup(t),alice=await signup(app,database,'alice'),bob=await signup(app,database,'bob')
 const a=await room(app,alice,'A'),b=await room(app,alice,'B')
 for(const set of [a,b]){
  assert.deepEqual((await call(app,alice,'GET',`/api/v1/rooms/${set.id}/service`)).json(),{roomId:set.id,byokEnabled:false,revision:0,scope:'account',providers:['doubao','deepseek','qwen'],configured:false})
  assert.equal((await call(app,alice,'GET',`/api/v1/rooms/${set.id}/configuration`)).statusCode,403)
  assert.equal((await save(app,alice,set)).statusCode,403)
  assert.equal((await call(app,bob,'GET',`/api/v1/rooms/${set.id}/service`)).statusCode,404)
  for(const suffix of ['/profiles/cruise','/profiles/cruise/credentials'])assert.equal((await call(app,alice,'PUT',`/api/v1/rooms/${set.id}`+suffix,profile)).statusCode,410)
 }
 assert.equal((await call(app,alice,'PATCH',`/api/v1/rooms/${a.id}`,{byokEnabled:true})).statusCode,400)
 assert.ok(!('profiles' in (await call(app,alice,'GET','/api/v1/bootstrap')).json()))
 await assert.rejects(database.query('INSERT INTO platform_admins(user_id) VALUES($1)',[alice.user.id]),/permission denied/)
})
test('account permission covers existing and future rooms, requires an administrator session, and uses bounded immutable audit',async t=>{
 const {app,database}=await setup(t),alice=await signup(app,database,'alice'),admin=await signup(app,database,'operator'),bob=await signup(app,database,'bob')
 await grantAdmin(database,admin);const a=await room(app,alice,'A'),b=await room(app,alice,'B')
 assert.equal((await grant(app,alice,alice,true)).statusCode,403)
 assert.equal((await call(app,null,'PUT',`/api/v1/admin/customers/${alice.tenantId}/service-access`,{byokEnabled:true})).statusCode,401)
 assert.equal((await grant(app,admin,alice,true)).json().service.revision,1)
 assert.equal((await grant(app,admin,alice,true)).json().service.revision,1)
 const future=await room(app,alice,'Future');assert.equal(future.byokEnabled,true)
 assert.equal((await save(app,alice,a,profile,1)).statusCode,200)
 const sets=(await call(app,admin,'GET',`/api/v1/admin/customers/${alice.tenantId}/sets`)).json().sets
 assert.ok(sets.every(set=>set.byokEnabled));assert.equal(sets.find(set=>set.id===b.id).configured,false)
 assert.equal((await grant(app,admin,alice,false)).json().service.revision,2)
 for(const set of [a,b,future])assert.equal((await call(app,alice,'GET',`/api/v1/rooms/${set.id}/profiles`)).statusCode,403)
 assert.equal((await database.withTenant(alice.tenantId,tx=>tx.query("SELECT model FROM room_speech_profiles WHERE room_id=$1 AND kind='cruise'",[a.id]))).rows[0].model,profile.model)
 const events=(await call(app,alice,'GET','/api/v1/security-audit?category=administration')).json().events.filter(event=>event.event_type==='account.client_config_permission_changed')
 assert.deepEqual(events.map(event=>Number(event.revision)),[2,1]);assert.ok(events.every(event=>event.actor_user_id===admin.user.id))
 assert.equal((await call(app,bob,'GET',`/api/v1/admin/customers/${alice.tenantId}/security-audit?category=administration`)).statusCode,403)
 assert.deepEqual((await database.withTenant(alice.tenantId,tx=>tx.query('SELECT * FROM account_service_audit'))).rows,[])
 await assert.rejects(database.withTenant(alice.tenantId,tx=>tx.query('DELETE FROM security_audit_events')),/permission denied/)
 await database.transaction(async tx=>{await tx.query('RESET ROLE');await tx.query('DELETE FROM platform_admins WHERE user_id=$1',[admin.user.id])})
 assert.equal((await grant(app,admin,alice,true)).statusCode,403)
})
test('each room has three independent profiles, fixed providers and tenant isolation',async t=>{
 const {app,database}=await setup(t),alice=await signup(app,database,'alice'),admin=await signup(app,database,'operator'),bob=await signup(app,database,'bob')
 await grantAdmin(database,admin);await grant(app,admin,alice,true)
 const a=await room(app,alice,'A'),b=await room(app,alice,'B'),foreign=await room(app,bob,'Foreign')
 assert.equal((await save(app,alice,a)).statusCode,200);assert.equal((await save(app,alice,b,{...profile,model:'second'})).statusCode,200)
 const first=(await call(app,alice,'GET',`/api/v1/rooms/${a.id}/configuration`)).json().groups,second=(await call(app,alice,'GET',`/api/v1/rooms/${b.id}/configuration`)).json().groups
 assert.equal(first.length,3);assert.equal(first.find(group=>group.kind==='cruise').model,profile.model);assert.equal(second.find(group=>group.kind==='cruise').model,'second')
 assert.equal((await save(app,alice,a,{...profile,endpoint:'https://attacker.invalid'},1)).statusCode,400)
 assert.equal((await save(app,alice,a,{...profile,provider:'https://attacker.invalid'},1)).statusCode,400)
 assert.equal((await call(app,bob,'GET',`/api/v1/rooms/${a.id}/configuration`)).statusCode,404)
 assert.deepEqual((await database.query('SELECT * FROM room_speech_profiles')).rows,[])
 await assert.rejects(database.withTenant(alice.tenantId,tx=>tx.query("INSERT INTO room_speech_profiles(tenant_id,room_id,kind) VALUES($1,$2,'barrage')",[alice.tenantId,foreign.id])),/foreign key/)
})

test('migration retains legacy preferences without copying credentials or enabling customer BYOK', async () => {
  const db = await PGlite.create()
  const tenantId = randomUUID(), rooms = [randomUUID(), randomUUID()]
  try {
    for (const filename of ['001_foundation.sql', '002_profiles.sql', '003_assets.sql']) {
      await db.exec(await readFile(new URL(`../migrations/${filename}`, import.meta.url), 'utf8'))
    }
    await db.query('INSERT INTO tenants(id,name) VALUES($1,$2)', [tenantId, 'Legacy'])
    for (const roomId of rooms) await db.query('INSERT INTO rooms(id,tenant_id,name) VALUES($1,$2,$3)', [roomId, tenantId, 'Existing set'])
    await db.query(`INSERT INTO speech_profiles(tenant_id,kind,provider,model,custom_prompt,credentials_encrypted)
      VALUES($1,'cruise','qwen','legacy-model','legacy-prompt','legacy-ciphertext')`, [tenantId])
    await db.exec(await readFile(new URL('../migrations/004_set_settings.sql', import.meta.url), 'utf8'))
    const migrated = (await db.query('SELECT room_id,model,custom_prompt,credentials_encrypted FROM room_speech_profiles ORDER BY room_id')).rows
    assert.equal(migrated.length, 2)
    assert.ok(migrated.every(row => rooms.includes(row.room_id) && row.model === 'legacy-model' && row.custom_prompt === 'legacy-prompt' && row.credentials_encrypted === null))
    assert.equal((await db.query('SELECT credentials_encrypted FROM speech_profiles')).rows[0].credentials_encrypted, 'legacy-ciphertext')
    assert.ok((await db.query('SELECT byok_enabled,revision FROM room_service_access')).rows.every(row => row.byok_enabled === false && Number(row.revision) === 0))
    assert.deepEqual((await db.query('SELECT * FROM platform_admins')).rows, [])
  } finally { await db.close() }
})

test('account migration preserves any old grant, keeps each set secret unchanged, and retires legacy runtime access', async () => {
  const db = await PGlite.create()
  const enabledTenant = randomUUID(), disabledTenant = randomUUID(), emptyTenant = randomUUID()
  const roomIds = [randomUUID(), randomUUID(), randomUUID()]
  const actorId = randomUUID(), oldAuditId = randomUUID()
  try {
    for (const filename of ['001_foundation.sql', '002_profiles.sql', '003_assets.sql', '004_set_settings.sql']) {
      await db.exec(await readFile(new URL(`../migrations/${filename}`, import.meta.url), 'utf8'))
    }
    for (const tenantId of [enabledTenant, disabledTenant, emptyTenant]) {
      await db.query('INSERT INTO tenants(id,name) VALUES($1,$2)', [tenantId, 'Migration fixture'])
    }
    for (const [index, roomId] of roomIds.entries()) {
      const tenantId = index < 2 ? enabledTenant : disabledTenant
      await db.query('INSERT INTO rooms(id,tenant_id,name) VALUES($1,$2,$3)', [roomId, tenantId, `Set ${index}`])
      await db.query('INSERT INTO room_service_access(tenant_id,room_id,byok_enabled,revision) VALUES($1,$2,$3,$4)',
        [tenantId, roomId, index === 1, index === 0 ? 2 : index === 1 ? 1 : 0])
      await db.query(`INSERT INTO room_speech_profiles(tenant_id,room_id,kind,custom_prompt,credentials_encrypted)
        VALUES($1,$2,'cruise',$3,$4)`, [tenantId, roomId, `prompt-${index}`, `room-specific-ciphertext-${index}`])
    }
    await db.query(`INSERT INTO service_access_audit(id,actor_user_id,tenant_id,room_id,old_byok_enabled,new_byok_enabled,revision)
      VALUES($1,$2,$3,$4,false,true,1)`, [oldAuditId, actorId, enabledTenant, roomIds[1]])
    const before = (await db.query('SELECT * FROM room_speech_profiles ORDER BY room_id')).rows
    await db.exec(await readFile(new URL('../migrations/005_account_service_access.sql', import.meta.url), 'utf8'))
    assert.deepEqual((await db.query('SELECT * FROM room_speech_profiles ORDER BY room_id')).rows, before)
    const accounts = (await db.query('SELECT tenant_id,byok_enabled,revision FROM account_service_access')).rows
    assert.equal(accounts.length, 3)
    assert.equal(accounts.find(row => row.tenant_id === enabledTenant).byok_enabled, true)
    assert.equal(Number(accounts.find(row => row.tenant_id === enabledTenant).revision), 2)
    assert.equal(accounts.find(row => row.tenant_id === disabledTenant).byok_enabled, false)
    assert.equal(accounts.find(row => row.tenant_id === emptyTenant).byok_enabled, false)
    assert.equal((await db.query('SELECT id FROM service_access_audit')).rows[0].id, oldAuditId)
    assert.deepEqual((await db.query('SELECT * FROM account_service_audit')).rows, [])
    const secured = (await db.query(`SELECT relrowsecurity,relforcerowsecurity FROM pg_class
      WHERE relname IN ('account_service_access','account_service_audit')`)).rows
    assert.equal(secured.length, 2)
    assert.ok(secured.every(row => row.relrowsecurity && row.relforcerowsecurity))
    await db.exec('SET ROLE livecast_app')
    assert.deepEqual((await db.query('SELECT * FROM account_service_access')).rows, [])
    await db.query("SELECT set_config('app.tenant_id',$1,false)", [enabledTenant])
    assert.equal((await db.query('SELECT * FROM account_service_access')).rows.length, 1)
    assert.deepEqual((await db.query('SELECT * FROM account_service_access WHERE tenant_id=$1', [disabledTenant])).rows, [])
    for (const table of ['room_service_access', 'service_access_audit']) {
      await assert.rejects(db.query(`SELECT * FROM ${table}`), /permission denied/)
      await assert.rejects(db.query(`DELETE FROM ${table}`), /permission denied/)
    }
  } finally { await db.close() }
})
