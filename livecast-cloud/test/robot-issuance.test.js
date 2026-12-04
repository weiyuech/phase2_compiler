import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { createDatabase } from '../server/db.js'
import { buildApp } from '../server/app.js'
import { authenticateIssuedRobot, issuedRobotInventoryOverlaps, listIssuedRobots, lookupIssuedRobots,
  registerRobotIssuance } from '../server/robot-issuance.js'
import { deviceCode } from '../server/runtime/robot-gateway.js'

const origin = 'http://127.0.0.1:4173'
const digest = token => createHash('sha256').update(token).digest('hex')
const board = '1234AAAABBBB'

test('one-time issuance, atomic binding and batch, tenant scope and irreversible code reservations', async t => {
  const database = await createDatabase()
  await database.migrate()
  let vendorStatus = 'available'
  const fileBoard = 'FE010A0B0C0D', observedBoard = 'BEEF12345678'
  const app = await buildApp({ database, origin, registerRoutes: api => registerRobotIssuance(api, {
    inventory: [{ deviceId: fileBoard }],
    readVendor: async () => ({ status: vendorStatus, devices: new Map([[observedBoard,
      { deviceId: observedBoard, deviceCode: deviceCode(observedBoard) }]]), reservedCodes: new Set(['LC-DADA-FEFE']) })
  }) })
  t.after(async () => { await app.close(); await database.close() })

  async function user(name) {
    const reply = await app.inject({ method: 'POST', url: '/api/v1/auth/register',
      headers: { origin, 'x-livecast-request': '1' }, payload: { name, email: name + '@test.local', password: 'factory-integration-2026' } })
    assert.equal(reply.statusCode, 201)
    const { user, csrfToken } = reply.json()
    return { ...user, headers: { origin, 'x-livecast-request': '1', cookie: reply.headers['set-cookie'].split(';')[0], 'x-csrf-token': csrfToken } }
  }
  const admin = await user('issuer'), customer = await user('factory-a'), other = await user('factory-b')
  await database.transaction(async tx => {
    await tx.query('RESET ROLE')
    await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)', [admin.id])
  })
  const room = async owner => {
    const result = await app.inject({ method: 'POST', url: '/api/v1/rooms', headers: owner.headers, payload: { name: 'Room' } })
    assert.equal(result.statusCode, 201)
    return result.json().room.id
  }
  const roomId = await room(customer), otherRoom = await room(other)
  const route = (who, tenant, payload, batch = false) => app.inject({ method: 'POST', headers: who.headers,
    url: '/api/v1/admin/customers/' + tenant + '/devices/issue' + (batch ? '/batch' : ''), payload })
  const issue = payload => route(admin, customer.tenantId, payload)
  const batch = devices => route(admin, customer.tenantId, { devices }, true)
  const owned = owner => database.withTenant(owner.tenantId, tx => listIssuedRobots(tx, owner.tenantId))
  const vendor = (owner, deviceId, code = deviceCode(deviceId)) => database.withTenant(owner.tenantId, tx =>
    tx.query('INSERT INTO vendor_robot_assignments(id,tenant_id,device_code,device_id) VALUES($1,$2,$3,$4)',
      [randomUUID(), owner.tenantId, code, deviceId]))

  assert.equal((await route(customer, customer.tenantId, { deviceId: board })).statusCode, 403)
  assert.equal((await issue({ deviceId: deviceCode(board) })).statusCode, 400)
  assert.equal((await issue({ deviceId: board, roomId: otherRoom })).statusCode, 404)
  for (const collision of [fileBoard, 'DD0012345678', 'AAAA0A0B0C0D', '0000DADAFEFE']) {
    assert.equal((await issue({ deviceId: collision })).statusCode, 409)
  }
  const result = await issue({ deviceId: board.toLowerCase(), roomId, name: 'Production board' })
  assert.equal(result.statusCode, 201)
  assert.equal(result.headers['cache-control'], 'no-store')
  const { token, ...details } = result.json().device
  assert.match(token, /^[A-Za-z0-9_-]{43}$/)
  assert.deepEqual(details, { deviceId: board, deviceCode: deviceCode(board), roomId, name: 'Production board' })
  const publicIdentity = { deviceId: board, deviceCode: deviceCode(board), tenantId: customer.tenantId, name: details.name }
  assert.deepEqual(await owned(customer), [publicIdentity])
  assert.deepEqual(await owned(other), [])
  assert.deepEqual(await authenticateIssuedRobot(database, board, digest(token)), publicIdentity)
  assert.equal(await authenticateIssuedRobot(database, board, digest('wrong')), null)
  assert.equal(await issuedRobotInventoryOverlaps(database, [{ deviceId: 'DEADAAAABBBB' }]), true)
  assert.deepEqual(await lookupIssuedRobots(database, admin.id, deviceCode(board)), [publicIdentity])
  await assert.rejects(lookupIssuedRobots(database, customer.id, board), { code: '42501' })
  await assert.rejects(database.withTenant(customer.tenantId, tx => tx.query('SELECT token_hash FROM issued_robot_devices')), { code: '42501' })
  for (const deviceId of [board, 'DEADAAAABBBB']) {
    const retry = await route(admin, other.tenantId, { deviceId })
    assert.equal(retry.statusCode, 409)
    assert.ok(!retry.body.includes(token))
  }
  await assert.rejects(vendor(other, 'ABCDAAAABBBB'), { code: '23505' })
  await assert.rejects(vendor(other, null, deviceCode(board)), { code: '23505' })
  await assert.rejects(database.withTenant(other.tenantId, tx => tx.query(
    'INSERT INTO robot_room_bindings(tenant_id,room_id,device_id) VALUES($1,$2,$3)', [other.tenantId, otherRoom, board])), { code: '23505' })
  assert.equal((await issue({ deviceId: '0011CCCC1111', roomId })).statusCode, 409)
  assert.deepEqual(await authenticateIssuedRobot(database, board, digest(token)), publicIdentity)

  await vendor(other, null, 'LC-FEFE-FEFE')
  await vendor(other, 'BBCC01010101')
  for (const deviceId of ['ABCD01010101', 'ABCDFEFEFEFE']) {
    assert.equal((await issue({ deviceId })).statusCode, 409)
  }
  const newBoard = 'A00100000001', second = 'A00100000002'
  assert.equal((await batch([{ deviceId: newBoard }, { deviceId: board }])).statusCode, 409)
  assert.equal((await batch([{ deviceId: newBoard }, { deviceId: 'B00200000001' }])).statusCode, 409)
  assert.equal((await batch(Array.from({ length: 101 }, () => ({ deviceId: newBoard })))).statusCode, 400)
  assert.deepEqual(await owned(customer), [publicIdentity])
  vendorStatus = 'unavailable'
  assert.equal((await issue({ deviceId: newBoard })).statusCode, 503)
  assert.equal((await issue({ deviceId: board })).statusCode, 409)
  assert.deepEqual(await owned(customer), [publicIdentity])
  vendorStatus = 'available'
  const issued = await batch([{ deviceId: second }, { deviceId: newBoard }])
  assert.equal(issued.statusCode, 201)
  assert.deepEqual(issued.json().devices.map(row => row.deviceId), [second, newBoard])
  assert.equal(new Set(issued.json().devices.map(row => row.token)).size, 2)
  const { rows } = await database.withTenant(customer.tenantId, tx => tx.query(`SELECT event_type,count(*)::int AS n
    FROM security_audit_events WHERE event_type IN ('admin.device_issued','admin.device_binding_changed')
    GROUP BY event_type ORDER BY event_type`))
  assert.deepEqual(rows, [{ event_type: 'admin.device_binding_changed', n: 1 }, { event_type: 'admin.device_issued', n: 3 }])
})

test('revocation invalidates the token immediately, frees the board, and is idempotent', async t => {
  const database = await createDatabase()
  await database.migrate()
  const app = await buildApp({ database, origin, registerRoutes: api => registerRobotIssuance(api, { inventory: [] }) })
  t.after(async () => { await app.close(); await database.close() })
  async function user(name) {
    const reply = await app.inject({ method: 'POST', url: '/api/v1/auth/register',
      headers: { origin, 'x-livecast-request': '1' }, payload: { name, email: name + '@rv.test.local', password: 'factory-integration-2026' } })
    assert.equal(reply.statusCode, 201)
    const { user, csrfToken } = reply.json()
    return { ...user, headers: { origin, 'x-livecast-request': '1', cookie: reply.headers['set-cookie'].split(';')[0], 'x-csrf-token': csrfToken } }
  }
  const admin = await user('revoker'), tenantA = await user('owner-a'), tenantB = await user('owner-b')
  await database.transaction(async tx => {
    await tx.query('RESET ROLE')
    await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)', [admin.id])
  })
  const makeRoom = async owner => {
    const reply = await app.inject({ method: 'POST', url: '/api/v1/rooms', headers: owner.headers, payload: { name: 'R' } })
    assert.equal(reply.statusCode, 201)
    return reply.json().room.id
  }
  const roomA = await makeRoom(tenantA)
  const board = 'C0FFEE123456'
  const issue = (who, tenant, payload) => app.inject({ method: 'POST', headers: who.headers,
    url: `/api/v1/admin/customers/${tenant}/devices/issue`, payload })
  const revoke = (who, tenant, payload) => app.inject({ method: 'POST', headers: who.headers,
    url: `/api/v1/admin/customers/${tenant}/devices/revoke`, payload })
  const identity = { deviceId: board, deviceCode: deviceCode(board), tenantId: tenantA.tenantId, name: 'Board' }

  const issued = await issue(admin, tenantA.tenantId, { deviceId: board, roomId: roomA, name: 'Board' })
  assert.equal(issued.statusCode, 201)
  const token = issued.json().device.token

  // Non-admin cannot revoke.
  assert.equal((await revoke(tenantA, tenantA.tenantId, { deviceId: board })).statusCode, 403)
  assert.equal((await revoke(admin, tenantA.tenantId, { deviceId: 'NOPE' })).statusCode, 400)

  const result = await revoke(admin, tenantA.tenantId, { deviceId: deviceCode(board), reason: '转售' })
  assert.equal(result.statusCode, 200)
  assert.deepEqual(result.json(), { revoked: true, deviceId: board, deviceCode: deviceCode(board) })
  assert.equal(result.headers['cache-control'], 'no-store')

  // RFC 7009: the token cannot be used again, and rollback to an old image
  // cannot authenticate it either because the live row is gone.
  assert.equal(await authenticateIssuedRobot(database, board, digest(token)), null)
  assert.deepEqual(await database.withTenant(tenantA.tenantId, tx => listIssuedRobots(tx, tenantA.tenantId)), [])
  const tombstone = await database.withTenant(tenantA.tenantId, tx =>
    tx.query('SELECT device_id,revoked_by,reason,token_hash_burned FROM revoked_robot_devices'))
  assert.equal(tombstone.rows.length, 1)
  assert.equal(tombstone.rows[0].device_id, board)
  assert.equal(tombstone.rows[0].revoked_by, admin.id)
  assert.equal(tombstone.rows[0].reason, '转售')
  assert.notEqual(tombstone.rows[0].token_hash_burned, digest(token))
  // Binding was removed with the revocation.
  const bindings = await database.withTenant(tenantA.tenantId, tx =>
    tx.query('SELECT 1 FROM robot_room_bindings WHERE device_id=$1', [board]))
  assert.equal(bindings.rows.length, 0)

  // Revoking again is HTTP 200 with revoked:false.
  const again = await revoke(admin, tenantA.tenantId, { deviceId: board })
  assert.equal(again.statusCode, 200)
  assert.equal(again.json().revoked, false)

  // The board is reusable by a different tenant with a fresh token.
  const reissued = await issue(admin, tenantB.tenantId, { deviceId: board, name: 'Second owner' })
  assert.equal(reissued.statusCode, 201, 'the short code reservation was released')
  const newToken = reissued.json().device.token
  assert.notEqual(newToken, token, 'a new credential is generated')
  assert.deepEqual(await authenticateIssuedRobot(database, board, digest(newToken)),
    { deviceId: board, deviceCode: deviceCode(board), tenantId: tenantB.tenantId, name: 'Second owner' })
  assert.equal(await authenticateIssuedRobot(database, board, digest(token)), null, 'old token still rejected')
})
