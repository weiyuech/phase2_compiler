import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readdir, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAuditArchive } from '../server/audit/archive.js'
import { createAuditStore } from '../server/audit/store.js'
import { createDevelopmentAuditMaintenance } from '../server/audit/maintenance-db.js'
import { createDatabase } from '../server/db.js'

const category = 'authentication'
const limits = { maxArchiveFiles: 2, maxArchiveBytes: 1024 * 1024 }
async function archiveFixture(t) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'audit-rotation-'))
  const archive = await createAuditArchive({ directory, encodedKey: randomBytes(32) })
  t.after(async () => { archive.destroy(); await rm(directory, { recursive: true, force: true }) })
  return { directory, archive }
}
function rows(tenantId, day, count = 1, scope = category) {
  return Array.from({ length: count }, (_, index) => ({
    id: randomUUID(), tenant_id: tenantId, category: scope,
    event_type: scope === 'authentication' ? 'auth.login' : 'configuration.updated',
    actor_user_id: null, target_id: null, revision: null, outcome: 'success', reason_code: null,
    created_at: `2025-01-${String(day).padStart(2, '0')}T00:00:00.${String(index).padStart(6, '0')}Z`,
  }))
}
async function retained(directory, tenantId, scope = category) {
  const path = join(directory, tenantId, scope)
  const names = await readdir(path)
  const sizes = await Promise.all(names.map(async name => (await stat(join(path, name))).size))
  return { names: names.sort(), bytes: sizes.reduce((sum, size) => sum + size, 0) }
}

test('archive ring evicts oldest event history, not file mtime, within each tenant/category', async t => {
  const { directory, archive } = await archiveFixture(t)
  const tenantId = randomUUID(), otherTenant = randomUUID()
  const newerRows = rows(tenantId, 2), oldestRows = rows(tenantId, 1), incomingRows = rows(tenantId, 3)
  const newer = await archive.write(tenantId, category, newerRows, limits)
  const oldest = await archive.write(tenantId, category, oldestRows, limits)
  const other = await archive.write(otherTenant, category, rows(otherTenant, 1), { ...limits, maxArchiveFiles: 1 })
  const otherCategory = await archive.write(tenantId, 'configuration', rows(tenantId, 1, 1, 'configuration'), { ...limits, maxArchiveFiles: 1 })
  await utimes(join(directory, tenantId, category, `${newer.archiveId}.audit`), new Date(0), new Date(0))
  const incoming = await archive.write(tenantId, category, incomingRows, limits)
  assert.equal(incoming.evictedFiles, 1)
  assert.deepEqual((await retained(directory, tenantId)).names, [`${newer.archiveId}.audit`, `${incoming.archiveId}.audit`].sort())
  await assert.rejects(archive.read(tenantId, category, oldest.archiveId), { code: 'AUDIT_ARCHIVE_UNAVAILABLE' })
  assert.deepEqual(await archive.read(tenantId, category, newer.archiveId), newerRows)
  assert.deepEqual(await archive.read(tenantId, category, incoming.archiveId), incomingRows)
  assert.equal((await archive.read(otherTenant, category, other.archiveId)).length, 1)
  assert.equal((await archive.read(tenantId, 'configuration', otherCategory.archiveId)).length, 1)
})

test('archive byte cap rotates whole batches even when the file cap has room', async t => {
  const { directory, archive } = await archiveFixture(t)
  const tenantId = randomUUID(), byteLimits = { maxArchiveFiles: 10, maxArchiveBytes: 4096 }
  const oldest = await archive.write(tenantId, category, rows(tenantId, 1, 6), byteLimits)
  const first = await retained(directory, tenantId)
  assert(first.bytes > 2048 && first.bytes <= byteLimits.maxArchiveBytes)
  const incomingRows = rows(tenantId, 2, 6)
  const incoming = await archive.write(tenantId, category, incomingRows, byteLimits)
  const after = await retained(directory, tenantId)
  assert.equal(incoming.evictedFiles, 1)
  assert(after.bytes <= byteLimits.maxArchiveBytes)
  assert.deepEqual(after.names, [`${incoming.archiveId}.audit`])
  assert.deepEqual(await archive.read(tenantId, category, incoming.archiveId), incomingRows)
  await assert.rejects(archive.read(tenantId, category, oldest.archiveId), { code: 'AUDIT_ARCHIVE_UNAVAILABLE' })
})

test('a batch larger than the byte cap fails before any prior history is removed', async t => {
  const { directory, archive } = await archiveFixture(t)
  const tenantId = randomUUID(), byteLimits = { maxArchiveFiles: 1, maxArchiveBytes: 4096 }
  const originalRows = rows(tenantId, 1)
  const original = await archive.write(tenantId, category, originalRows, byteLimits)
  const before = await retained(directory, tenantId)
  await assert.rejects(archive.write(tenantId, category, rows(tenantId, 2, 30), byteLimits), { code: 'AUDIT_ARCHIVE_UNAVAILABLE' })
  assert.deepEqual(await retained(directory, tenantId), before)
  assert.deepEqual(await archive.read(tenantId, category, original.archiveId), originalRows)
})

test('retry reuses the verified batch and completes rotation plus stale temporary cleanup', async t => {
  const { directory, archive } = await archiveFixture(t)
  const tenantId = randomUUID(), incomingRows = rows(tenantId, 3)
  await archive.write(tenantId, category, rows(tenantId, 1), { ...limits, maxArchiveFiles: 3 })
  await archive.write(tenantId, category, rows(tenantId, 2), { ...limits, maxArchiveFiles: 3 })
  const incoming = await archive.write(tenantId, category, incomingRows, { ...limits, maxArchiveFiles: 3 })
  const temporary = join(directory, tenantId, category, `.${randomUUID()}.tmp`)
  await writeFile(temporary, 'incomplete encrypted write', { mode: 0o600, flag: 'wx' })
  const retry = await archive.write(tenantId, category, incomingRows, { ...limits, maxArchiveFiles: 1 })
  assert.equal(retry.archiveId, incoming.archiveId)
  assert.equal(retry.evictedFiles, 2)
  assert.deepEqual((await retained(directory, tenantId)).names, [`${incoming.archiveId}.audit`])
  assert.deepEqual(await archive.read(tenantId, category, incoming.archiveId), incomingRows)
  const again = await archive.write(tenantId, category, incomingRows, { ...limits, maxArchiveFiles: 1 })
  assert.equal(again.evictedFiles, 0)
})

test('corrupt previous archives block rotation without deleting any file', async t => {
  const { directory, archive } = await archiveFixture(t)
  const tenantId = randomUUID(), oneFile = { ...limits, maxArchiveFiles: 1 }
  const original = await archive.write(tenantId, category, rows(tenantId, 1), oneFile)
  const path = join(directory, tenantId, category, `${original.archiveId}.audit`)
  await writeFile(path, 'corrupt encrypted envelope')
  const before = await retained(directory, tenantId)
  await assert.rejects(archive.write(tenantId, category, rows(tenantId, 2), oneFile), { code: 'AUDIT_ARCHIVE_UNAVAILABLE' })
  assert.deepEqual(await retained(directory, tenantId), before)
})

async function storeFixture(t, options = {}) {
  const { directory, archive } = await archiveFixture(t)
  const database = await createDatabase()
  await database.migrate()
  t.after(() => database.close())
  const tenantId = randomUUID()
  await database.query('INSERT INTO tenants(id,name) VALUES($1,$2)', [tenantId, 'Audit rotation fixture'])
  const maintenance = createDevelopmentAuditMaintenance(database, { allowDevelopmentMaintenance: true, production: false })
  const policyFor = () => ({ maxOnlineEvents: 4, batchSize: 1, maxArchiveFiles: 1, maxArchiveBytes: 4096 })
  const store = createAuditStore({ database, archive: options.wrapArchive?.(archive) || archive, maintenance, policyFor })
  const input = { tenantId, eventType: 'auth.login', outcome: 'success' }
  return { directory, archive, database, tenantId, store, input }
}

test('serialized maintenance rotates one scope while keeping the final archived batch and remaining online row', async t => {
  const { directory, archive, database, tenantId, store, input } = await storeFixture(t)
  for (let index = 0; index < 4; index++) await store.record(input)
  const initial = (await database.withTenant(tenantId, tx => tx.query('SELECT id FROM security_audit_events ORDER BY created_at,id'))).rows
  const results = await Promise.all(Array.from({ length: 3 }, () => store.maintainCategory(tenantId, category, { reserve: 3 })))
  assert.equal(results.reduce((sum, result) => sum + result.archived, 0), 3)
  const online = (await database.withTenant(tenantId, tx => tx.query('SELECT id FROM security_audit_events'))).rows
  assert.deepEqual(online, [initial[3]])
  const files = await retained(directory, tenantId)
  assert.equal(files.names.length, 1)
  assert(files.bytes <= 4096)
  const saved = await archive.read(tenantId, category, files.names[0].slice(0, -6))
  assert.deepEqual(saved.map(row => row.id), [initial[2].id])
})

test('archive verification failure retains online rows even after local archive rotation succeeded', async t => {
  let rejectRead = false
  const { directory, database, tenantId, store, input } = await storeFixture(t, {
    wrapArchive: archive => ({ ...archive, read: (...args) => rejectRead ? Promise.reject(new Error('verification unavailable')) : archive.read(...args) }),
  })
  for (let index = 0; index < 4; index++) await store.record(input)
  await store.maintainCategory(tenantId, category, { reserve: 1 })
  const before = (await database.withTenant(tenantId, tx => tx.query('SELECT id FROM security_audit_events ORDER BY created_at,id'))).rows
  rejectRead = true
  await assert.rejects(store.maintainCategory(tenantId, category, { reserve: 2 }), /verification unavailable/)
  const after = (await database.withTenant(tenantId, tx => tx.query('SELECT id FROM security_audit_events ORDER BY created_at,id'))).rows
  assert.deepEqual(after, before)
  assert.equal((await retained(directory, tenantId)).names.length, 1)
})
