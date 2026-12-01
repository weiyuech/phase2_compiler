import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { buildApp } from '../server/app.js'
import { createDatabase } from '../server/db.js'
import { registerLegacyTours } from '../server/legacy-tours.js'

export const legacyOrigin = 'http://127.0.0.1:4173'

export async function createLegacyContext(t, { runtime = null, directLegacyRuntime = null } = {}) {
  const database = await createDatabase()
  await database.migrate()
  const app = await buildApp({ database, origin: legacyOrigin,
    registerRoutes: api => registerLegacyTours(api, { runtime }) })
  if (directLegacyRuntime) app.decorate('directLegacyRuntime', directLegacyRuntime)
  t.after(async () => { await app.close(); await database.close() })

  async function register(name, email) {
    const response = await app.inject({ method: 'POST', url: '/api/v1/auth/register',
      headers: { origin: legacyOrigin, 'x-livecast-request': '1' },
      payload: { name, email, password: 'legacy-tour-test-2026' } })
    assert.equal(response.statusCode, 201, response.body)
    const body = response.json()
    return { ...body.user, csrfToken: body.csrfToken,
      headers: { origin: legacyOrigin, 'x-livecast-request': '1',
        cookie: response.headers['set-cookie'].split(';')[0], 'x-csrf-token': body.csrfToken } }
  }

  const a = await register('Client A', 'legacy-a@example.test')
  const b = await register('Client B', 'legacy-b@example.test')
  const admin = await register('Platform Admin', 'legacy-admin@example.test')
  await database.transaction(async tx => {
    await tx.query('RESET ROLE')
    await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)', [admin.id])
  })

  async function room(owner, name = 'Legacy room') {
    const response = await app.inject({ method: 'POST', url: '/api/v1/rooms', headers: owner.headers, payload: { name } })
    assert.equal(response.statusCode, 201, response.body)
    return response.json().room.id
  }

  async function device(owner, roomId, deviceId, name = 'Issued legacy board') {
    await database.withTenant(owner.tenantId, async tx => {
      await tx.query(`INSERT INTO issued_robot_devices(id,tenant_id,device_id,name,token_hash,issued_by)
        VALUES($1,$2,$3,$4,$5,$6)`, [randomUUID(), owner.tenantId, deviceId, name,
        createHash('sha256').update(randomUUID()).digest('hex'), admin.id])
      await tx.query('INSERT INTO robot_room_bindings(tenant_id,room_id,device_id) VALUES($1,$2,$3)',
        [owner.tenantId, roomId, deviceId])
    })
    return deviceId
  }

  async function audio(owner, roomId, name) {
    const assetId = randomUUID()
    await database.withTenant(owner.tenantId, async tx => {
      await tx.query(`INSERT INTO audio_assets(id,tenant_id,name,mime,sample_rate,channels,duration_ms,bytes)
        VALUES($1,$2,$3,'audio/mpeg',16000,1,1000,$4)`, [assetId, owner.tenantId, name, Buffer.from(`audio:${name}`)])
      await tx.query('INSERT INTO room_audio_assets(tenant_id,room_id,asset_id) VALUES($1,$2,$3)',
        [owner.tenantId, roomId, assetId])
    })
    return assetId
  }

  function request(owner, method, url, payload) {
    return app.inject({ method, url, payload, headers: owner.headers })
  }
  const own = roomId => `/api/v1/rooms/${roomId}/legacy`
  const managed = (tenantId, roomId) => `/api/v1/admin/customers/${tenantId}/sets/${roomId}/legacy`

  return { database, app, a, b, admin, room, device, audio, request, own, managed }
}

export async function createApiRobot(context, owner, roomId, deviceId) {
  const response = await context.request(context.admin, 'POST', context.managed(owner.tenantId, roomId) + '/robots', { deviceId })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().robot
}
