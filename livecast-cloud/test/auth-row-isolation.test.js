import test from 'node:test'
import assert from 'node:assert/strict'
import { createDatabase } from '../server/db.js'
import { buildApp } from '../server/app.js'

const origin='http://127.0.0.1:4173'

test('serving role cannot scan other accounts or sessions; scoped login/session and platform admin lookup still work', async t => {
  const database=await createDatabase();await database.migrate()
  const app=await buildApp({database,origin})
  t.after(async()=>{await app.close();await database.close()})
  const request=(method,url,payload,session)=>app.inject({method,url,payload,headers:{origin,'x-livecast-request':'1',...(session?.headers||{})}})
  async function register(name,email){
    const response=await request('POST','/api/v1/auth/register',{name,email,password:'auth-row-test-123'})
    assert.equal(response.statusCode,201,response.body)
    const body=response.json(),identity=(await database.query('SELECT tenant_id FROM public.livecast_auth_user_for_login($1)',[email])).rows[0]
    return {...body,tenantId:identity.tenant_id,headers:{cookie:response.headers['set-cookie'].split(';')[0],'x-csrf-token':body.csrfToken}}
  }
  const customer=await register('客户甲','customer-a@example.test')
  const other=await register('客户乙','customer-b@example.test')
  assert.equal((await database.query('SELECT id FROM users')).rows.length,0)
  assert.equal((await database.query('SELECT token_hash FROM sessions')).rows.length,0)
  assert.equal((await database.withTenant(customer.tenantId,tx=>tx.query('SELECT id FROM users'))).rows.length,1)
  assert.equal((await database.withTenant(other.tenantId,tx=>tx.query('SELECT id FROM users WHERE tenant_id=$1',[customer.tenantId]))).rows.length,0)
  assert.equal((await database.withTenant(customer.tenantId,tx=>tx.query('SELECT token_hash FROM sessions'))).rows.length,1)
  assert.equal((await request('GET','/api/v1/auth/me',undefined,customer)).statusCode,200)
  const login=await request('POST','/api/v1/auth/login',{email:'customer-a@example.test',password:'auth-row-test-123'})
  assert.equal(login.statusCode,200,login.body)

  const staff=await register('喵飞员工','staff@example.test')
  await database.transaction(async tx=>{
    await tx.query('RESET ROLE')
    await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)',[staff.user.id])
  })
  const customers=await request('GET','/api/v1/admin/customers?audience=customers',undefined,staff)
  assert.equal(customers.statusCode,200,customers.body)
  assert.equal(customers.json().customers.length,2)
  assert.equal((await database.query('SELECT public.livecast_platform_admin_check($1,false) AS allowed',[staff.user.id])).rows[0].allowed,true)
})
