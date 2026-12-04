import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createDatabase } from '../server/db.js'
import { buildApp } from '../server/app.js'
import { createVault } from '../server/secrets.js'
import { createExtensions } from '../server/extensions.js'

test('real HTTP shutdown aborts active rewrite before waiting for connections to drain', { skip: !process.env.LIVECAST_SOCKET_TESTS, timeout: 10000 }, async () => {
  const origin = 'http://127.0.0.1:4188'
  const database = await createDatabase(); await database.migrate()
  let entered, cancelled = false
  const started = new Promise(resolve => { entered = resolve })
  const app = await buildApp({ database, origin, extensionRoutes: createExtensions({ vault: createVault(randomBytes(32)), origin,
    fetchImpl: async (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => { cancelled = true; reject(signal.reason) }, { once: true }); entered()
    }),
  }) })
  let pending
  try {
    const registration = await app.inject({ method: 'POST', url: '/api/v1/auth/register', headers: { origin, 'x-livecast-request': '1' }, payload: { name: 'Shutdown', email: 'shutdown@example.test', password: 'test-only-password' } })
    const cookie = registration.headers['set-cookie'].split(';')[0]
    const headers = { origin, cookie, 'x-csrf-token': registration.json().csrfToken, 'content-type': 'application/json' }
    const call = (method, url, payload) => app.inject({ method, url, headers, payload })
    const room = (await call('POST', '/api/v1/rooms', { name: 'Test' })).json().room
    const point = (await call('POST', `/api/v1/rooms/${room.id}/points`, { name: 'Point', body: 'test original' })).json().point
    assert.equal(database.mode, 'pglite')
    const userId = registration.json().user.id
    await database.transaction(async tx => { await tx.query('RESET ROLE'); await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)', [userId]) })
    const owner = registration.json().user.tenantId
    assert.equal((await call('PUT', `/api/v1/admin/customers/${owner}/sets/${room.id}/configuration/cruise`, {currentPassword:'test-only-password',revision:0,profile:{provider:'doubao',model:'test',voice:'',fallbackProvider:'none'},credentials:{doubaoKey:'not-a-real-key'}})).statusCode,200)
    await app.listen({ host: '127.0.0.1', port: 4188 })
    pending = fetch(`${origin}/api/v1/rooms/${room.id}/points/${point.id}/rewrite`, { method: 'POST', headers, body: '{}' })
    await started
    await app.close()
    assert.equal(cancelled, true)
    assert.equal((await pending).status, 422)
  } finally { await app.close(); await database.close() }
})
