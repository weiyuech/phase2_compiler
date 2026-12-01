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
