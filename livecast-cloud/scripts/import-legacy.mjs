#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import { basename, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseBuffer } from 'music-metadata'
import { createDatabase } from '../server/db.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DEVICE = /^[0-9A-F]{12}$/
const MAX_JSON_BYTES = 1024 * 1024
const MAX_MP3_BYTES = 5 * 1024 * 1024
const ARGUMENTS = new Map([
  ['--source', 'source'],
  ['--tenant-id', 'tenantId'],
  ['--room-id', 'roomId'],
  ['--device-id', 'deviceId'],
  ['--database-url', 'databaseUrl'],
])

const sha256 = value => createHash('sha256').update(value).digest('hex')
const pointKey = value => JSON.stringify([value.mapName, value.pathName, value.goalId, value.goalObject || ''])

function stableUuid(...parts) {
  const hex = sha256(parts.join('\n')).slice(0, 32).split('')
  hex[12] = '5'
  hex[16] = ['8', '9', 'a', 'b'][parseInt(hex[16], 16) % 4]
  const value = hex.join('')
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`
}

function validText(value, maximum, { empty = false } = {}) {
  return typeof value === 'string' && value.trim() === value && value.length <= maximum && (empty || value.length > 0)
}

export function parseLegacyImportArgs(argv) {
  const options = { apply: false }
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]
    if (argument === '--apply') {
      if (options.apply) throw new Error('Duplicate --apply argument')
      options.apply = true
      continue
    }
    const key = ARGUMENTS.get(argument)
    if (!key) throw new Error(`Unknown argument: ${argument}`)
    if (options[key] !== undefined || index + 1 >= argv.length || argv[index + 1].startsWith('--')) {
      throw new Error(`Missing or duplicate value for ${argument}`)
    }
    options[key] = argv[++index]
  }
  for (const key of ARGUMENTS.values()) {
    if (typeof options[key] !== 'string' || !options[key]) throw new Error(`Required argument: ${[...ARGUMENTS].find(([, value]) => value === key)[0]}`)
  }
  if (!UUID.test(options.tenantId) || !UUID.test(options.roomId)) throw new Error('Tenant and room IDs must be UUIDs')
  if (!DEVICE.test(options.deviceId)) throw new Error('Device ID must contain 12 uppercase hexadecimal characters')
  if (options.databaseUrl.length > 2048) throw new Error('Database URL is too long')
  options.source = resolve(options.source)
  return options
}

async function readBytes(file, maximum) {
  const info = await stat(file)
  if (!info.isFile() || info.size < 1 || info.size > maximum) throw new Error(`File size must be 1-${maximum} bytes`)
  return readFile(file)
}

async function readJson(file, maximum = MAX_JSON_BYTES) {
  const bytes = await readBytes(file, maximum)
  return { bytes, value: JSON.parse(bytes.toString('utf8')), sourceHash: sha256(bytes) }
}

function normalizeTour(value) {
  if (Array.isArray(value)) return { name: '老机器巡游', repeatCount: 1, entries: value }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('tour-list.json must be an array or an object')
  const entries = value.items ?? value.points ?? value.tour
  if (!Array.isArray(entries)) throw new Error('tour-list.json object must contain an items array')
  const name = value.name ?? '老机器巡游'
  const repeatCount = value.repeatCount ?? value.repeat_count ?? 1
  if (!validText(name, 80)) throw new Error('Tour name is invalid')
  if (!Number.isInteger(repeatCount) || repeatCount < 1 || repeatCount > 100) throw new Error('Tour repeat count is invalid')
  return { name, repeatCount, entries }
}

async function discoverPoints(source, unresolved) {
  const root = join(source, 'flatfiles')
  const points = []
  const seen = new Set()
  let visited = 0

  async function visit(directory, parts) {
    if (visited >= 1000) {
      unresolved.push({ source: relative(source, directory), reason: 'Flatfile limit of 1000 entries exceeded' })
      return
    }
    let entries
    try { entries = await readdir(directory, { withFileTypes: true }) }
    catch (error) {
      if (parts.length === 0 && error.code === 'ENOENT') return
      unresolved.push({ source: relative(source, directory), reason: `Directory could not be read: ${error.code || error.message}` })
      return
    }
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    for (const entry of entries) {
      visited++
      if (parts.length < 2) {
        if (!validText(entry.name, 120)) {
          unresolved.push({ source: join(...parts, entry.name), reason: 'Map or path name is invalid' })
          continue
        }
        if (entry.isDirectory()) await visit(join(directory, entry.name), [...parts, entry.name])
        else if (!entry.isSymbolicLink()) unresolved.push({ source: join(...parts, entry.name), reason: 'Expected map/path directories' })
        continue
      }
      if (!entry.isFile() || extname(entry.name).toLowerCase() !== '.json') {
        if (!entry.isSymbolicLink()) unresolved.push({ source: join(...parts, entry.name), reason: 'Ignored non-JSON or symbolic-link entry' })
        continue
      }
      if (points.length >= 500) {
        unresolved.push({ source: join(...parts, entry.name), reason: 'Point limit of 500 exceeded' })
        continue
      }
      const file = join(directory, entry.name)
      const sourcePath = relative(source, file).split(sep).join('/')
      try {
        const { bytes, value, sourceHash } = await readJson(file)
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Point JSON must be an object')
        if (typeof value.body !== 'string' || value.body.length > 50000) throw new Error('Point body must be a string of at most 50000 characters')
        const stem = basename(entry.name, extname(entry.name))
        const separator = stem.indexOf('-')
        const goalId = separator < 0 ? stem : stem.slice(0, separator)
        const fileObject = separator < 0 ? '' : stem.slice(separator + 1)
        const goalObject = fileObject || value.goal_object || ''
        if (!validText(goalId, 80) || !validText(goalObject, 120, { empty: true })) throw new Error('Goal ID or object is invalid')
        if (typeof goalObject !== 'string') throw new Error('Goal object must be a string')
        const mapName = parts[0], pathName = parts[1]
        const point = {
          mapName, pathName, goalId, goalObject,
          name: validText(value.name, 80) ? value.name : `${goalObject || '点位'} ${goalId}`.slice(0, 80),
          body: value.body,
          playMode: value.body.trim() ? 'tts' : 'mp3',
          sourceHash,
          sourcePath,
          audio: [],
        }
        const key = pointKey(point)
        if (seen.has(key)) {
          unresolved.push({ source: sourcePath, sourceHash, reason: 'Duplicate map/path/goal/object reference' })
          continue
        }
        seen.add(key)
        points.push(point)
        if (value.mp3_file !== undefined) {
          unresolved.push({ source: sourcePath, sourceHash, reason: 'External mp3_file reference was not followed; only the cruising-audio pool is imported' })
        }
      } catch (error) {
        unresolved.push({ source: sourcePath, reason: `Invalid point file: ${error.message}` })
      }
    }
  }

  await visit(root, [])
  return points
}

function resolveTourPoints(tour, points, unresolved) {
  const byKey = new Map(points.map(point => [pointKey(point), point]))
  const routePoints = []
  for (const [index, entry] of tour.entries.slice(0, 100).entries()) {
    const source = `tour-list.json[${index}]`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      unresolved.push({ source, reason: 'Tour entry must be an object' })
      continue
    }
    const mapName = entry.map_name, pathName = entry.path_name
    const goalId = typeof entry.goal_id === 'number' && Number.isSafeInteger(entry.goal_id) ? String(entry.goal_id) : entry.goal_id
    const goalObject = entry.goal_object ?? ''
    if (!validText(mapName, 120) || !validText(pathName, 120) || !validText(goalId, 80)
      || !validText(goalObject, 120, { empty: true }) || !['tts', 'mp3'].includes(entry.play_mode ?? 'tts')) {
      unresolved.push({ source, reason: 'Tour entry has invalid map/path/goal/object or play_mode' })
      continue
    }
    let point = byKey.get(pointKey({ mapName, pathName, goalId, goalObject }))
    if (!point && !goalObject) {
      const candidates = points.filter(item => item.mapName === mapName && item.pathName === pathName && item.goalId === goalId)
      if (candidates.length === 1) point = candidates[0]
      else if (candidates.length > 1) unresolved.push({ source, reason: 'Tour reference is ambiguous without goal_object' })
    }
    if (!point) {
      unresolved.push({ source, reason: `Unresolved point reference: ${mapName}/${pathName}/${goalId}${goalObject ? '-' + goalObject : ''}` })
      continue
    }
    point.playMode = entry.play_mode ?? 'tts'
    routePoints.push(point)
  }
  if (tour.entries.length > 100) {
    for (let index = 100; index < tour.entries.length; index++) {
      unresolved.push({ source: `tour-list.json[${index}]`, reason: 'Route item limit of 100 exceeded' })
    }
  }
  return routePoints
}

async function readAudioPools(source, points, unresolved) {
  let total = 0
  for (const point of points) {
    if (point.playMode !== 'mp3') continue
    const directory = join(source, 'cruising-audio', point.mapName, point.pathName, point.goalId)
    let entries
    try { entries = await readdir(directory, { withFileTypes: true }) }
    catch (error) {
      unresolved.push({ source: point.sourcePath, sourceHash: point.sourceHash,
        reason: `MP3 pool could not be read: ${error.code || error.message}` })
      continue
    }
    entries = entries.filter(entry => entry.isFile() && extname(entry.name).toLowerCase() === '.mp3')
      .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    for (const entry of entries) {
      const file = join(directory, entry.name)
      const sourcePath = relative(source, file).split(sep).join('/')
      if (point.audio.length >= 20 || total >= 100 || !validText(entry.name, 160)) {
        unresolved.push({ source: sourcePath, reason: 'Audio name or per-point/total audio limit is invalid' })
        continue
      }
      try {
        const bytes = await readBytes(file, MAX_MP3_BYTES)
        const { format } = await parseBuffer(bytes, { mimeType: 'audio/mpeg', size: bytes.length }, { duration: true, skipCovers: true })
        if (format.container !== 'MPEG' || !/^MPEG [12](?:\.5)? Layer 3$/.test(format.codec || '') || format.hasVideo
          || format.sampleRate !== 16000 || format.numberOfChannels !== 1 || !Number.isFinite(format.duration)
          || format.duration <= 0 || format.duration > 60) throw new Error('MP3 must be 16 kHz mono and at most 60 seconds')
        point.audio.push({ name: entry.name, bytes, durationMs: Math.ceil(format.duration * 1000), sourceHash: sha256(bytes), sourcePath })
        total++
      } catch (error) {
        unresolved.push({ source: sourcePath, reason: `Invalid MP3: ${error.message}` })
      }
    }
    if (!point.audio.length) unresolved.push({ source: point.sourcePath, sourceHash: point.sourceHash, reason: 'MP3 point has no usable audio assets' })
  }
}

export async function readLegacyImportSource(sourceDirectory) {
  const source = resolve(sourceDirectory)
  let info
  try { info = await stat(source) } catch { throw new Error(`Source directory does not exist: ${source}`) }
  if (!info.isDirectory()) throw new Error(`Source is not a directory: ${source}`)
  const unresolved = []
  let tour = { name: '老机器巡游', repeatCount: 1, entries: [] }, tourSourceHash = null
  try {
    const file = await readJson(join(source, 'tour-list.json'))
    tourSourceHash = file.sourceHash
    tour = normalizeTour(file.value)
  } catch (error) {
    unresolved.push({ source: 'tour-list.json', reason: error.message })
  }
  const points = await discoverPoints(source, unresolved)
  const routePoints = resolveTourPoints(tour, points, unresolved)
  await readAudioPools(source, points, unresolved)
  return { source, points, routePoints, route: { name: tour.name, repeatCount: tour.repeatCount, sourceHash: tourSourceHash }, unresolved }
}

function materialize(plan, options) {
  const robotId = stableUuid('legacy-robot', options.tenantId, options.roomId, options.deviceId)
  const points = plan.points.map(point => ({
    ...point,
    id: stableUuid('legacy-point', options.tenantId, options.roomId, robotId, pointKey(point)),
    robotId,
    verified: false,
    audio: point.audio.map(asset => ({ ...asset, id: stableUuid('legacy-audio', options.tenantId, asset.sourceHash, asset.sourcePath) })),
  }))
  const ids = new Map(points.map(point => [pointKey(point), point.id]))
  const routeId = stableUuid('legacy-route', options.tenantId, options.roomId, robotId, 'tour-list.json')
  const route = {
    id: routeId,
    robotId,
    name: plan.route.name,
    repeatCount: plan.route.repeatCount,
    sourceHash: plan.route.sourceHash,
    status: 'draft',
    pointIds: plan.routePoints.map(point => ids.get(pointKey(point))).filter(Boolean),
  }
  return { robotId, points, route }
}

function publicResult(plan, model, apply) {
  const assets = model.points.flatMap(point => point.audio.map(asset => ({
    id: asset.id, pointId: point.id, name: asset.name, sourceHash: asset.sourceHash, sourcePath: asset.sourcePath,
  })))
  return {
    apply,
    source: plan.source,
    robot: { id: model.robotId, deviceId: null },
    points: model.points.map(point => ({
      id: point.id, robotId: point.robotId, mapName: point.mapName, pathName: point.pathName,
      goalId: point.goalId, goalObject: point.goalObject || null, name: point.name, body: point.body,
      playMode: point.playMode, audioAssetIds: point.audio.map(asset => asset.id), verified: false,
      sourceHash: point.sourceHash, sourcePath: point.sourcePath,
    })),
    route: model.route,
    assets,
    unresolved: plan.unresolved,
    summary: { points: model.points.length, routeItems: model.route.pointIds.length, assets: assets.length, unresolved: plan.unresolved.length },
  }
}

async function applyImport(database, options, plan, model) {
  return database.withTenant(options.tenantId, async tx => {
    const room = await tx.query('SELECT id FROM rooms WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [options.tenantId, options.roomId])
    if (!room.rows.length) throw new Error('Target room does not exist in the specified tenant')
    const binding = await tx.query(`SELECT d.device_id FROM issued_robot_devices d
      JOIN robot_room_bindings b ON b.tenant_id=d.tenant_id AND b.device_id=d.device_id
      WHERE d.tenant_id=$1 AND d.device_id=$2 AND b.room_id=$3`, [options.tenantId, options.deviceId, options.roomId])
    if (!binding.rows.length) throw new Error('Issued device is not bound to the specified tenant and room')

    await tx.query(`INSERT INTO legacy_tour_robots(id,tenant_id,room_id,device_id) VALUES($1,$2,$3,$4)
      ON CONFLICT (tenant_id,room_id,device_id) DO NOTHING`,
    [model.robotId, options.tenantId, options.roomId, options.deviceId])
    const robot = await tx.query(`SELECT id FROM legacy_tour_robots WHERE tenant_id=$1 AND room_id=$2 AND device_id=$3`,
      [options.tenantId, options.roomId, options.deviceId])
    if (robot.rows[0]?.id !== model.robotId) throw new Error('Existing legacy robot ID does not match this source identity')

    const uniqueAssets = new Map()
    for (const point of model.points) for (const asset of point.audio) uniqueAssets.set(asset.id, asset)
    for (const asset of uniqueAssets.values()) {
      const existing = await tx.query('SELECT id FROM audio_assets WHERE tenant_id=$1 AND id=$2', [options.tenantId, asset.id])
      if (!existing.rows.length) {
        const usage = await tx.query(`SELECT count(*)::int AS count,coalesce(sum(octet_length(bytes)),0)::bigint AS bytes
          FROM audio_assets WHERE tenant_id=$1`, [options.tenantId])
        if (usage.rows[0].count >= 100 || Number(usage.rows[0].bytes) + asset.bytes.length > 50 * 1024 * 1024) {
          throw new Error('Tenant audio asset count or storage limit would be exceeded')
        }
        await tx.query(`INSERT INTO audio_assets(id,tenant_id,name,mime,sample_rate,channels,duration_ms,bytes)
          VALUES($1,$2,$3,'audio/mpeg',16000,1,$4,$5)`,
        [asset.id, options.tenantId, asset.name, asset.durationMs, asset.bytes])
      }
      await tx.query(`INSERT INTO room_audio_assets(tenant_id,room_id,asset_id) VALUES($1,$2,$3)
        ON CONFLICT DO NOTHING`, [options.tenantId, options.roomId, asset.id])
    }

    for (const point of model.points) {
      await tx.query(`INSERT INTO legacy_tour_points(
        id,tenant_id,room_id,robot_id,map_name,path_name,goal_id,goal_object,name,body,play_mode,verified,source_hash,source_path)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,false,$12,$13)
        ON CONFLICT (tenant_id,room_id,robot_id,map_name,path_name,goal_id,goal_object) DO UPDATE SET
          name=EXCLUDED.name,body=EXCLUDED.body,play_mode=EXCLUDED.play_mode,verified=false,
          verified_at=NULL,verified_by=NULL,source_hash=EXCLUDED.source_hash,source_path=EXCLUDED.source_path,updated_at=now()`,
      [point.id, options.tenantId, options.roomId, model.robotId, point.mapName, point.pathName,
        point.goalId, point.goalObject, point.name, point.body, point.playMode, point.sourceHash, point.sourcePath])
      const saved = await tx.query(`SELECT id FROM legacy_tour_points WHERE tenant_id=$1 AND room_id=$2 AND robot_id=$3
        AND map_name=$4 AND path_name=$5 AND goal_id=$6 AND goal_object=$7`,
      [options.tenantId, options.roomId, model.robotId, point.mapName, point.pathName, point.goalId, point.goalObject])
      if (saved.rows[0]?.id !== point.id) throw new Error(`Existing point ID conflicts with source: ${point.sourcePath}`)
      await tx.query(`DELETE FROM legacy_tour_point_audio WHERE tenant_id=$1 AND room_id=$2 AND robot_id=$3 AND point_id=$4`,
        [options.tenantId, options.roomId, model.robotId, point.id])
      for (const [position, asset] of point.audio.entries()) {
        await tx.query(`INSERT INTO legacy_tour_point_audio(tenant_id,room_id,robot_id,point_id,asset_id,position)
          VALUES($1,$2,$3,$4,$5,$6)`, [options.tenantId, options.roomId, model.robotId, point.id, asset.id, position])
      }
    }

    await tx.query(`INSERT INTO legacy_tour_routes(id,tenant_id,room_id,robot_id,name,status,repeat_count,source_hash)
      VALUES($1,$2,$3,$4,$5,'draft',$6,$7)
      ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,status='draft',repeat_count=EXCLUDED.repeat_count,
        source_hash=EXCLUDED.source_hash,updated_at=now()`,
    [model.route.id, options.tenantId, options.roomId, model.robotId, model.route.name, model.route.repeatCount, model.route.sourceHash])
    await tx.query(`DELETE FROM legacy_tour_route_items WHERE tenant_id=$1 AND room_id=$2 AND robot_id=$3 AND route_id=$4`,
      [options.tenantId, options.roomId, model.robotId, model.route.id])
    for (const [position, pointId] of model.route.pointIds.entries()) {
      await tx.query(`INSERT INTO legacy_tour_route_items(tenant_id,room_id,robot_id,route_id,point_id,position)
        VALUES($1,$2,$3,$4,$5,$6)`, [options.tenantId, options.roomId, model.robotId, model.route.id, pointId, position])
    }
  })
}

export async function importLegacyData(options, { database: suppliedDatabase = null } = {}) {
  const required = ['source', 'tenantId', 'roomId', 'deviceId', 'databaseUrl']
  for (const key of required) if (typeof options?.[key] !== 'string' || !options[key]) throw new Error(`Missing import option: ${key}`)
  if (!UUID.test(options.tenantId) || !UUID.test(options.roomId) || !DEVICE.test(options.deviceId)) throw new Error('Invalid tenant, room, or device ID')
  const plan = await readLegacyImportSource(options.source)
  const model = materialize(plan, options)
  const result = publicResult(plan, model, options.apply === true)
  result.robot.deviceId = options.deviceId
  if (options.apply !== true) return result

  const database = suppliedDatabase || createDatabase({ databaseUrl: options.databaseUrl })
  try {
    await applyImport(database, options, plan, model)
    const saved = await database.withTenant(options.tenantId, tx => tx.query('SELECT version FROM legacy_tour_routes WHERE tenant_id=$1 AND room_id=$2 AND id=$3',
      [options.tenantId, options.roomId, model.route.id]))
    result.route.version = saved.rows[0]?.version ?? 0
    return result
  } finally {
    if (!suppliedDatabase) await database.close()
  }
}

async function main() {
  let options
  try {
    options = parseLegacyImportArgs(process.argv.slice(2))
    const result = await importLegacyData(options)
    console.log(JSON.stringify(result, null, 2))
  } catch (error) {
    const secret = options?.databaseUrl || ''
    const raw = String(error?.message || error)
    const message = secret ? raw.split(secret).join('[redacted]') : raw
    console.error(`Legacy import failed: ${message}`)
    process.exitCode = 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
