import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { importLegacyData, parseLegacyImportArgs, readLegacyImportSource } from '../scripts/import-legacy.mjs'
import { createLegacyContext } from './legacy-test-helpers.js'

const execute = promisify(execFile)
const cli = fileURLToPath(new URL('../scripts/import-legacy.mjs', import.meta.url))
const tone = fileURLToPath(new URL('./fixtures/tone.mp3', import.meta.url))
const tenantId = '11111111-1111-4111-8111-111111111111'
const roomId = '22222222-2222-4222-8222-222222222222'
const deviceId = 'A00100000001'

async function sampleSource(t) {
  const source = await mkdtemp(join(tmpdir(), 'legacy-import-'))
  t.after(async () => { await rm(source, { recursive: true, force: true }) })
  const points = join(source, 'flatfiles', 'map', 'path')
  const audio = join(source, 'cruising-audio', 'map', 'path', '2')
  await mkdir(points, { recursive: true })
  await mkdir(audio, { recursive: true })
  await writeFile(join(points, '1-car.json'), JSON.stringify({ body: 'Imported TTS body', goal_object: 'car' }))
  await writeFile(join(points, '2-bike.json'), JSON.stringify({ body: '', goal_object: 'bike' }))
  await writeFile(join(points, 'bad.json'), '{not json')
  await writeFile(join(source, 'tour-list.json'), JSON.stringify([
    { map_name: 'map', path_name: 'path', goal_id: 1, goal_object: 'car', play_mode: 'tts' },
    { map_name: 'map', path_name: 'path', goal_id: 2, goal_object: 'bike', play_mode: 'mp3' },
    { map_name: 'map', path_name: 'path', goal_id: 99, play_mode: 'tts' },
  ]))
  await copyFile(tone, join(audio, '01-first.mp3'))
  await copyFile(tone, join(audio, '02-second.mp3'))
  await writeFile(join(audio, '03-bad.mp3'), 'not an mp3')
  await writeFile(join(source, '.env'), 'SOURCE_ONLY_SECRET=must-not-be-read\n')
  return source
}

function options(source) {
  return { source, tenantId, roomId, deviceId, databaseUrl: 'postgres://import:secret@example.invalid/livecast', apply: false }
}

test('arguments are explicit, dry-run is default and missing absolute sources are reported', async t => {
  const parsed = parseLegacyImportArgs(['--source', '/tmp/source', '--tenant-id', tenantId, '--room-id', roomId,
    '--device-id', deviceId, '--database-url', 'postgres://hidden@example.invalid/db'])
  assert.equal(parsed.apply, false)
  assert.equal(parsed.source, '/tmp/source')
  assert.throws(() => parseLegacyImportArgs(['--source', '/tmp/source']), /Required argument/)
  assert.throws(() => parseLegacyImportArgs(['--source', '/tmp/source', '--tenant-id', tenantId, '--room-id', roomId,
    '--device-id', deviceId, '--database-url', 'postgres://hidden', '--unknown']), /Unknown argument/)
  await assert.rejects(readLegacyImportSource('/definitely/not/a/legacy/source'), /Source directory does not exist/)
  await assert.rejects(importLegacyData(options('/definitely/not/a/legacy/source')), /Source directory does not exist/)
})

test('sample dry-run writes nothing; apply imports draft unverified points, ordered MP3s and unresolved items', async t => {
  const source = await sampleSource(t)
  const x = await createLegacyContext(t)
  const targetRoom = await x.room(x.a)
  const otherRoom = await x.room(x.b)
  const board = await x.device(x.a, targetRoom, deviceId)
  await x.device(x.b, otherRoom, 'B00200000002')
  const input = { ...options(source), tenantId: x.a.tenantId, roomId: targetRoom, deviceId: board }

  const dry = await importLegacyData(input, { database: x.database })
  assert.equal(dry.apply, false)
  assert.equal(dry.summary.points, 2)
  assert.equal(dry.summary.routeItems, 2)
  assert.equal(dry.summary.assets, 2)
  assert.ok(dry.summary.unresolved >= 3)
  assert.ok(dry.points.every(point => point.verified === false && /^[0-9a-f]{64}$/.test(point.sourceHash)))
  assert.equal(dry.route.status, 'draft')
  assert.deepEqual(dry.points.find(point => point.goalId === '2').audioAssetIds,
    dry.assets.filter(asset => asset.pointId === dry.points.find(point => point.goalId === '2').id).map(asset => asset.id))
  for (const table of ['legacy_tour_robots', 'legacy_tour_points', 'legacy_tour_routes', 'audio_assets']) {
    assert.equal((await x.database.withTenant(x.a.tenantId, tx => tx.query(`SELECT * FROM ${table}`))).rows.length, 0, table)
  }

  await assert.rejects(importLegacyData({ ...input, roomId: otherRoom, apply: true }, { database: x.database }), /Target room does not exist/)
  assert.equal((await x.database.withTenant(x.a.tenantId, tx => tx.query('SELECT id FROM legacy_tour_robots'))).rows.length, 0)

  const applied = await importLegacyData({ ...input, apply: true }, { database: x.database })
  assert.equal(applied.apply, true)
  assert.equal(applied.summary.points, 2)
  assert.equal(applied.summary.assets, 2)
  const points = await x.database.withTenant(x.a.tenantId, tx => tx.query(`SELECT * FROM legacy_tour_points
    WHERE tenant_id=$1 ORDER BY goal_id`, [x.a.tenantId]))
  assert.equal(points.rows.length, 2)
  assert.ok(points.rows.every(point => point.verified === false && point.verified_at === null && point.verified_by === null))
  assert.ok(points.rows.every(point => /^[0-9a-f]{64}$/.test(point.source_hash)))
  const routes = await x.database.withTenant(x.a.tenantId, tx => tx.query('SELECT * FROM legacy_tour_routes WHERE tenant_id=$1', [x.a.tenantId]))
  assert.equal(routes.rows.length, 1)
  assert.equal(routes.rows[0].status, 'draft')
  assert.equal(routes.rows[0].version, 0)
  assert.match(routes.rows[0].source_hash, /^[0-9a-f]{64}$/)
  const audio = await x.database.withTenant(x.a.tenantId, tx => tx.query(`SELECT a.position,a.asset_id,f.name
    FROM legacy_tour_point_audio a JOIN audio_assets f ON f.tenant_id=a.tenant_id AND f.id=a.asset_id
    WHERE a.tenant_id=$1 ORDER BY a.position`, [x.a.tenantId]))
  assert.deepEqual(audio.rows.map(row => row.name), ['01-first.mp3', '02-second.mp3'])
  assert.deepEqual(audio.rows.map(row => row.position), [0, 1])
  assert.equal((await x.database.withTenant(x.a.tenantId, tx => tx.query('SELECT asset_id FROM room_audio_assets WHERE tenant_id=$1', [x.a.tenantId]))).rows.length, 2)
  assert.equal((await x.database.withTenant(x.a.tenantId, tx => tx.query('SELECT id FROM legacy_tour_runs'))).rows.length, 0)
  assert.equal((await x.database.withTenant(x.b.tenantId, tx => tx.query('SELECT id FROM legacy_tour_points'))).rows.length, 0)

  const repeated = await importLegacyData({ ...input, apply: true }, { database: x.database })
  assert.equal(repeated.summary.points, 2)
  assert.equal((await x.database.withTenant(x.a.tenantId, tx => tx.query('SELECT id FROM legacy_tour_points'))).rows.length, 2)
  assert.equal((await x.database.withTenant(x.a.tenantId, tx => tx.query('SELECT id FROM audio_assets'))).rows.length, 2)
  assert.equal((await x.database.withTenant(x.a.tenantId, tx => tx.query('SELECT id FROM legacy_tour_routes'))).rows.length, 1)
  assert.equal((await x.database.withTenant(x.a.tenantId, tx => tx.query('SELECT route_id FROM legacy_tour_route_items'))).rows.length, 2)

  const listed = await x.request(x.a, 'GET', x.own(targetRoom))
  assert.equal(listed.statusCode, 200, listed.body)
  assert.equal(listed.json().points.length, 2)
  assert.equal(listed.json().routes[0].status, 'draft')
  assert.ok(listed.json().points.every(point => point.verified === false))
})

test('CLI dry-run does not expose database credentials or source env contents', async t => {
  const source = await sampleSource(t)
  const secretUrl = 'postgres://cli-user:cli-secret@example.invalid/livecast'
  const { stdout, stderr } = await execute(process.execPath, [cli, '--source', source, '--tenant-id', tenantId,
    '--room-id', roomId, '--device-id', deviceId, '--database-url', secretUrl])
  assert.equal(stderr, '')
  const result = JSON.parse(stdout)
  assert.equal(result.apply, false)
  assert.equal(result.summary.points, 2)
  assert.ok(!stdout.includes('cli-secret'))
  assert.ok(!stdout.includes('SOURCE_ONLY_SECRET'))
  assert.ok(!stdout.includes('must-not-be-read'))
  assert.ok(await readFile(join(source, '.env'), 'utf8'), 'source .env remains untouched')
})
