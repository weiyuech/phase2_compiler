import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { buildApp } from '../server/app.js'
import { createDatabase } from '../server/db.js'
import { tokenHash } from '../server/auth.js'
import { randomBytes } from 'node:crypto'
import { createExtensions } from '../server/extensions.js'
import { createVault } from '../server/secrets.js'

const origin = 'http://127.0.0.1:4173'
const password = 'a-long-test-password-123'
const anonymousHeaders = { origin, 'x-livecast-request': '1' }
async function setup(t, options = {}) {
  const database = await createDatabase()
  await database.migrate()
  const app = await buildApp({ database, origin, extensionRoutes: createExtensions({ vault: createVault(randomBytes(32)) }), ...options })
  t.after(async () => { await app.close(); await database.close() })
  return { app, database }
}
async function register(app, label = 'alice') {
  const result = await app.inject({ method: 'POST', url: '/api/v1/auth/register', headers: anonymousHeaders,
    payload: { name: label, email: `${label}@example.com`, password } })
  assert.equal(result.statusCode, 201, result.body)
  const { user, csrfToken } = result.json()
  const cookie = result.headers['set-cookie'].split(';')[0]
  return { user, csrfToken, cookie, headers: { origin, cookie, 'x-csrf-token': csrfToken }, result }
}
const call = (app, user, method, url, payload) => app.inject({ method, url, payload, headers: user.headers })
async function room(app, user, name = 'Room') {
  const result = await call(app, user, 'POST', '/api/v1/rooms', { name, liveUrl: '' })
  assert.equal(result.statusCode, 201, result.body)
  return result.json().room
}

test('real password hashing, opaque sessions, origin/CSRF checks, session rotation, expiry and logout', async t => {
  const { app, database } = await setup(t)
  assert.equal((await app.inject('/api/v1/bootstrap')).statusCode, 401)
  const payload = { name: 'Alice', email: 'alice@example.com', password }
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload })).statusCode, 403)
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/auth/register', headers: { ...anonymousHeaders, origin: 'https://attacker.example' }, payload })).statusCode, 403)
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/auth/register', headers: { ...anonymousHeaders, 'content-type': 'text/plain' }, payload: JSON.stringify(payload) })).statusCode, 415)
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/auth/register', headers: anonymousHeaders, payload: { ...payload, password: 'short' } })).statusCode, 400)
  const alice = await register(app)
  assert.match(alice.result.headers['set-cookie'], /HttpOnly/)
  assert.match(alice.result.headers['set-cookie'], /SameSite=Lax/)
  assert.equal(alice.result.headers['cache-control'], 'no-store')
  const account = (await database.query('SELECT password_hash FROM livecast_auth_user_for_login($1)', ['alice@example.com'])).rows[0]
  assert.match(account.password_hash, /^scrypt\$32768\$/)
  assert.ok(!account.password_hash.includes(password))
  const session = (await database.withTenant(alice.user.tenantId, tx => tx.query('SELECT token_hash,user_id,tenant_id,csrf_token,expires_at,created_at FROM sessions WHERE user_id=$1', [alice.user.id]))).rows[0]
  const rawToken = alice.cookie.split('=')[1]
  assert.equal(session.token_hash, tokenHash(rawToken))
  assert.ok(!JSON.stringify(session).includes(rawToken))
  const me = await app.inject({ url: '/api/v1/auth/me', headers: { cookie: alice.cookie } })
  assert.deepEqual(me.json(), { user: alice.user, csrfToken: alice.csrfToken })
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/rooms', headers: { origin, cookie: alice.cookie }, payload: { name: 'Forbidden' } })).statusCode, 403)
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/rooms', headers: { ...alice.headers, 'x-csrf-token': 'wrong' }, payload: { name: 'Forbidden' } })).statusCode, 403)
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: anonymousHeaders, payload: { email: 'alice@example.com', password: 'wrong-password-1234' } })).statusCode, 401)
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: anonymousHeaders, payload: { email: 'nobody@example.com', password } })).statusCode, 401)
  const login = await call(app, alice, 'POST', '/api/v1/auth/login', { email: 'ALICE@EXAMPLE.COM', password })
  assert.equal(login.statusCode, 200, login.body)
  assert.notEqual(login.headers['set-cookie'].split(';')[0], alice.cookie)
  assert.equal((await app.inject({ url: '/api/v1/auth/me', headers: { cookie: alice.cookie } })).statusCode, 401)
  const current = { headers: { origin, cookie: login.headers['set-cookie'].split(';')[0], 'x-csrf-token': login.json().csrfToken } }
  assert.equal((await call(app, current, 'POST', '/api/v1/auth/logout', {})).statusCode, 200)
  assert.equal((await call(app, current, 'GET', '/api/v1/bootstrap')).statusCode, 401)
  const fresh = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: anonymousHeaders, payload: { email: 'alice@example.com', password } })
  const freshCookie = fresh.headers['set-cookie'].split(';')[0]
  await database.transaction(async tx => {
    await tx.query('RESET ROLE')
    await tx.query('UPDATE sessions SET expires_at=$1 WHERE user_id=$2', [new Date(0).toISOString(), alice.user.id])
  })
  assert.equal((await app.inject({ url: '/api/v1/auth/me', headers: { cookie: freshCookie } })).statusCode, 401)
})

test('two users cannot read or mutate each other’s rooms, points or profiles through API IDs', async t => {
  const { app, database } = await setup(t)
  const alice = await register(app), bob = await register(app, 'bob')
  const staleWorkspace = await app.inject({ url: '/api/v1/bootstrap', headers: { ...bob.headers, 'x-workspace-user': alice.user.id } })
  assert.equal(staleWorkspace.statusCode, 401)
  assert.ok(!('rooms' in staleWorkspace.json()))
  const matchingWorkspace = await app.inject({ url: '/api/v1/bootstrap', headers: { ...bob.headers, 'x-workspace-user': bob.user.id } })
  assert.equal(matchingWorkspace.statusCode, 200)
  const refreshIdentity = await app.inject({ url: '/api/v1/auth/me', headers: { ...bob.headers, 'x-workspace-user': alice.user.id } })
  assert.equal(refreshIdentity.statusCode, 200)
  assert.equal(refreshIdentity.json().user.id, bob.user.id)
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/rooms', headers: { ...bob.headers, 'x-csrf-token': alice.csrfToken }, payload: { name: 'CSRF' } })).statusCode, 403)
  const aRoom = await room(app, alice, 'Private room'), bRoom = await room(app, bob, 'Bob room')
  const pointResult = await call(app, alice, 'POST', `/api/v1/rooms/${aRoom.id}/points`, { name: '入口大厅', body: 'Private narration', sort: 1 })
  assert.equal(pointResult.statusCode, 201)
  const point = pointResult.json().point
  const aBase = `/api/v1/rooms/${aRoom.id}`
  for (const [method, url, body] of [
    ['PATCH', aBase, { name: 'stolen' }], ['DELETE', aBase],
    ['GET', `${aBase}/points`], ['POST', `${aBase}/points`, { name: 'stolen' }],
    ['PATCH', `${aBase}/points/${point.id}`, { body: 'stolen' }], ['DELETE', `${aBase}/points/${point.id}`],
    ['PATCH', `/api/v1/rooms/${bRoom.id}/points/${point.id}`, { body: 'stolen' }],
  ]) assert.equal((await call(app, bob, method, url, body)).statusCode, 404, `${method} ${url}`)
  const forgedTenant = await call(app, bob, 'POST', '/api/v1/rooms', { name: 'stolen', tenantId: alice.user.id })
  assert.equal(forgedTenant.statusCode, 400)
  const aTenant = alice.user.tenantId
  const bTenant = bob.user.tenantId
  await database.withTenant(aTenant, tx => tx.query('INSERT INTO account_service_access(tenant_id,byok_enabled) VALUES($1,true)', [aTenant]))
  await database.withTenant(bTenant, tx => tx.query('INSERT INTO account_service_access(tenant_id,byok_enabled) VALUES($1,true)', [bTenant]))
  const profile = { provider: 'qwen', model: 'test-model', voice: 'test-voice', promptMode: 'default', customPrompt: '', styleRequirement: '', fallbackProvider: 'deepseek', fallbackModel: 'fallback-model', deepseekPlatform: 'ark' }
  assert.equal((await call(app, alice, 'PUT', `${aBase}/configuration/cruise`, { profile, revision: 0, currentPassword: password })).statusCode, 200)
  const ownProfiles = (await call(app, alice, 'GET', `${aBase}/profiles`)).json().profiles
  assert.equal(ownProfiles.find(p => p.kind === 'cruise').deepseekPlatform, 'ark')
  assert.equal(ownProfiles.find(p => p.kind === 'cruise').fallbackModel, 'fallback-model')
  assert.equal(ownProfiles.find(p => p.kind === 'barrage').customPrompt, undefined)
  const bobProfiles = (await call(app, bob, 'GET', `/api/v1/rooms/${bRoom.id}/profiles`)).json().profiles
  assert.equal(bobProfiles.find(p => p.kind === 'cruise').customPrompt, undefined)
  const bootstrap = (await call(app, bob, 'GET', '/api/v1/bootstrap')).json()
  assert.equal(bootstrap.rooms.length, 1)
  assert.equal(bootstrap.rooms[0].id, bRoom.id)
  assert.equal(bootstrap.rooms[0].byokEnabled, true)
  assert.equal(bootstrap.user.platformAdmin, false)
  assert.ok(!('profiles' in bootstrap))
  assert.deepEqual(bootstrap.capabilities, { gateway: false, collector: false, emailRecovery: false })
  assert.ok(!JSON.stringify(bootstrap).includes('tenant_id'))
  assert.ok(!JSON.stringify(bootstrap).includes('Private'))
  const changed = await call(app, alice, 'PATCH', `${aBase}/points/${point.id}`, { enabled: false, body: 'Updated', playMode: 'mp3' })
  assert.equal(changed.json().point.enabled, false)
  assert.equal(changed.json().point.body, 'Updated')
  assert.equal((await call(app, alice, 'DELETE', aBase)).statusCode, 200)
  const tenantId = alice.user.tenantId
  assert.equal((await database.withTenant(tenantId, tx => tx.query('SELECT * FROM points'))).rows.length, 0)
})

test('database RLS is default deny under a non-owner role, rejects cross-tenant writes and resets every transaction', async t => {
  const { app, database } = await setup(t)
  const alice = await register(app), bob = await register(app, 'bob')
  const aRoom = await room(app, alice, 'Alice'), bRoom = await room(app, bob, 'Bob')
  const aTenant = alice.user.tenantId
  const bTenant = bob.user.tenantId
  assert.deepEqual((await database.query('SELECT * FROM rooms')).rows, [])
  assert.deepEqual((await database.query('SELECT * FROM points')).rows, [])
  assert.deepEqual((await database.query('SELECT * FROM speech_profiles')).rows, [])
  const role = (await database.query(`SELECT current_user,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user`)).rows[0]
  assert.equal(role.current_user, 'livecast_app')
  assert.equal(role.rolsuper, false)
  assert.equal(role.rolbypassrls, false)
  const owner = (await database.query("SELECT tableowner FROM pg_tables WHERE schemaname='public' AND tablename='rooms'")).rows[0]
  assert.notEqual(owner.tableowner, 'livecast_app')
  await assert.rejects(database.query('INSERT INTO rooms(id,tenant_id,name) VALUES($1,$2,$3)', [randomUUID(), aTenant, 'no context']), /row-level security/)
  await assert.rejects(database.withTenant(bTenant, tx => tx.query('INSERT INTO rooms(id,tenant_id,name) VALUES($1,$2,$3)', [randomUUID(), aTenant, 'forged'])), /row-level security/)
  const modified = await database.withTenant(bTenant, tx => tx.query('UPDATE rooms SET name=$1 WHERE id=$2 RETURNING id', ['bad', aRoom.id]))
  assert.equal(modified.rows.length, 0)
  await assert.rejects(database.withTenant(aTenant, tx => tx.query('UPDATE rooms SET tenant_id=$1 WHERE id=$2', [bTenant, aRoom.id])), /row-level security/)
  const parallel = await Promise.all(Array.from({ length: 16 }, (_, index) => database.withTenant(index % 2 ? aTenant : bTenant, tx => tx.query('SELECT id FROM rooms'))))
  parallel.forEach((result, index) => assert.deepEqual(result.rows.map(row => row.id), [index % 2 ? aRoom.id : bRoom.id]))
  assert.deepEqual((await database.query('SELECT * FROM rooms')).rows, [])
  await assert.rejects(database.withTenant(aTenant, async tx => { await tx.query('SELECT * FROM rooms'); throw new Error('intentional rollback') }), /intentional rollback/)
  assert.deepEqual((await database.query('SELECT * FROM rooms')).rows, [])
  assert.deepEqual((await database.withTenant(bTenant, tx => tx.query('SELECT id FROM rooms'))).rows.map(row => row.id), [bRoom.id])
})

test('validation prevents server paths, unsupported URLs, dangerous fields and oversized inputs', async t => {
  const { app } = await setup(t)
  const alice = await register(app)
  for (const liveUrl of ['http://live.douyin.com/1', 'https://evil.example/1', 'https://user:pass@live.douyin.com/1', 'file:///etc/passwd',
    'https://live.douyin.com/123', 'https://live.douyin.com/12345?tracking=1', 'https://live.douyin.com/12345#fragment']) {
    assert.equal((await call(app, alice, 'POST', '/api/v1/rooms', { name: 'Invalid', liveUrl })).statusCode, 400)
  }
  const valid = await call(app, alice, 'POST', '/api/v1/rooms', { name: 'Live', liveUrl: 'https://live.douyin.com/12345' })
  assert.equal(valid.statusCode, 201)
  const endpoint = `/api/v1/rooms/${valid.json().room.id}/points`
  assert.equal((await call(app, alice, 'POST', endpoint, { name: 'x', filePath: '/etc/passwd' })).statusCode, 400)
  assert.equal((await call(app, alice, 'POST', endpoint, { name: 'x', enabled: 'true' })).statusCode, 400)
  assert.equal((await call(app, alice, 'POST', endpoint, { name: 'x', sort: -1 })).statusCode, 400)
  assert.equal((await call(app, alice, 'POST', endpoint, { name: 'x', body: 'x'.repeat(50001) })).statusCode, 400)
  assert.equal((await call(app, alice, 'PUT', '/api/v1/profiles/cruise', { provider: 'qwen', apiKey: 'do-not-store' })).statusCode, 410)
  for (let index = 0; index < 11; index++) assert.equal((await call(app, alice, 'POST', endpoint, { name: `Point ${index}` })).statusCode, 201)
  const competing = await Promise.all([call(app, alice, 'POST', endpoint, { name: 'last one' }), call(app, alice, 'POST', endpoint, { name: 'competing' })])
  assert.deepEqual(competing.map(result => result.statusCode).sort(), [201, 409])
  assert.equal((await call(app, alice, 'POST', endpoint, { name: 'Overflow' })).statusCode, 409)
  assert.equal((await call(app, alice, 'GET', '/api/v1/rooms/not-an-id/points')).statusCode, 404)
  for (let count = 0; count < 10; count++) {
    const attempt = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: anonymousHeaders, payload: { email: 'unknown@example.com', password: 'short' } })
    assert.equal(attempt.statusCode, 400)
  }
  const throttled = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: anonymousHeaders, payload: { email: 'unknown@example.com', password: 'short' } })
  assert.equal(throttled.statusCode, 429)
})

test('PGlite persists account/content across restart and migration is idempotent; production cannot use it', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'livecast-backend-test-'))
  let database, app
  try {
    database = await createDatabase({ dataDir })
    await database.migrate()
    await database.migrate()
    app = await buildApp({ database, origin })
    const alice = await register(app)
    const saved = await room(app, alice, 'Persisted')
    await app.close(); app = null
    await database.close(); database = null
    database = await createDatabase({ dataDir })
    await database.migrate()
    app = await buildApp({ database, origin })
    const result = await app.inject({ url: '/api/v1/bootstrap', headers: { cookie: alice.cookie } })
    assert.equal(result.statusCode, 200)
    assert.equal(result.json().rooms[0].id, saved.id)
    await assert.rejects(createDatabase({ production: true }), /requires DATABASE_URL/)
    await assert.rejects(buildApp({ database, production: true, origin }), /HTTPS/)
  } finally {
    if (app) await app.close()
    if (database) await database.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('production cookie flags and protected extension routes', async t => {
  const { app } = await setup(t, { production: true, origin: 'https://livecast.example', extensionRoutes: async server => {
    server.get('/api/v1/extension', async request => ({ userId: request.auth.userId }))
  } })
  const signup = await app.inject({ method: 'POST', url: '/api/v1/auth/register', headers: { origin: 'https://livecast.example', 'x-livecast-request': '1' }, payload: { name: 'Test', email: 'test@example.com', password } })
  assert.equal(signup.statusCode, 201)
  assert.match(signup.headers['set-cookie'], /Secure/)
  assert.match(signup.headers['strict-transport-security'], /max-age/)
  assert.equal((await app.inject('/api/v1/extension')).statusCode, 401)
  const result = await app.inject({ url: '/api/v1/extension', headers: { cookie: signup.headers['set-cookie'].split(';')[0] } })
  assert.equal(result.json().userId, signup.json().user.id)
  assert.ok(result.headers['content-security-policy'].includes("frame-ancestors 'none'"))
})

test('forwarded client IP is honored only for explicitly trusted proxy IPs and CIDRs', async t => {
  const { app, database } = await setup(t, { trustedProxy: ['127.0.0.1/32', '::1'], extensionRoutes: async server => {
    server.get('/api/v1/client-address', async request => ({ ip: request.ip }))
  } })
  const alice = await register(app)
  const forwarded = { ...alice.headers, 'x-forwarded-for': '198.51.100.42' }
  const trusted = await app.inject({ url: '/api/v1/client-address', headers: forwarded, remoteAddress: '127.0.0.1' })
  assert.equal(trusted.json().ip, '198.51.100.42')
  const trustedV6 = await app.inject({ url: '/api/v1/client-address', headers: forwarded, remoteAddress: '::1' })
  assert.equal(trustedV6.json().ip, '198.51.100.42')
  const spoofed = await app.inject({ url: '/api/v1/client-address', headers: forwarded, remoteAddress: '203.0.113.10' })
  assert.equal(spoofed.json().ip, '203.0.113.10')
  const appendedSpoof = await app.inject({ url: '/api/v1/client-address', headers: { ...alice.headers, 'x-forwarded-for': '192.0.2.200, 198.51.100.42' }, remoteAddress: '127.0.0.1' })
  assert.equal(appendedSpoof.json().ip, '198.51.100.42')
  const defaultApp = await buildApp({ database, origin, extensionRoutes: async server => {
    server.get('/api/v1/client-address', async request => ({ ip: request.ip }))
  } })
  t.after(() => defaultApp.close())
  const ignored = await defaultApp.inject({ url: '/api/v1/client-address', headers: forwarded, remoteAddress: '127.0.0.1' })
  assert.equal(ignored.json().ip, '127.0.0.1')
  for (const invalid of [true, 1, null, [], ['127.0.0.1', true], 'loopback', 'localhost', '0.0.0.0/0', '::/0', '127.0.0.1/33', '::1/129', '127.0.0.1/abc']) {
    await assert.rejects(buildApp({ database, origin, trustedProxy: invalid }), /trustedProxy/)
  }
})
