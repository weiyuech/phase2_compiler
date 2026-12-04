import multipart from '@fastify/multipart'
import { parseBuffer } from 'music-metadata'
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { Transform } from 'node:stream'
import { fail, id, object } from './validation.js'
import { requireSet } from './profiles.js'
import { requirePlatformAdmin } from './admin.js'
import { correctGeneratedAudioOnset } from './generated-audio-onset.js'
import { detectSentenceBoundaries } from './audio-silence.js'

const MAX_FILE_BYTES = 50 * 1024 * 1024
const MAX_REQUEST_BYTES = MAX_FILE_BYTES + 64 * 1024
const MAX_TENANT_BYTES = 1024 * 1024 * 1024
export const MAX_ASSETS = 100
// Library capacity is separate from the stationary playlist limit above.
const MAX_LIBRARY_ASSETS = 1000
const URL_LIFETIME_MS = 10 * 60 * 1000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const FIELDS = 'id,name,mime,sample_rate,channels,duration_ms,octet_length(bytes) AS size,created_at,stationary_group_id,stationary_tts_key IS NOT NULL AS generated,sentence_end_ms'
const isLegacySentence = asset => asset.generated && /-第\d+轮-第\d+句\.mp3$/.test(asset.name)
const metadata = row => ({ id: row.id, name: row.name, mime: row.mime, sampleRate: row.sample_rate,
  source: row.generated ? 'stationary-tts' : 'upload', stationaryGroupId: row.stationary_group_id,
  legacySentence: isLegacySentence(row),
  channels: row.channels, durationMs: row.duration_ms, size: row.size, createdAt: row.created_at,
  // A boundary list is the only thing that makes an asset interruptible.
  insertable: Array.isArray(row.sentence_end_ms) && row.sentence_end_ms.length > 0 })
const noStore = async (_request, reply) => { reply.header('Cache-Control', 'private, no-store') }
const scoped = (app, request, callback) => app.database.withTenant(request.auth.tenantId, tx => callback(tx, request.auth.tenantId))

export async function readStationaryPlaylist(tx, tenantId, roomId, playbackMode) {
  const { rows } = await tx.query(`SELECT a.id,a.name,a.sentence_end_ms,a.stationary_tts_key IS NOT NULL AS generated
    FROM room_flow_audio f JOIN audio_assets a ON a.tenant_id=f.tenant_id AND a.id=f.asset_id
    WHERE f.tenant_id=$1 AND f.room_id=$2 AND f.flow='stationary' AND f.scene='speech'
    ORDER BY f.position`, [tenantId, roomId])
  if (!rows.length) fail(409, '请先选择定点 MP3 音频并保存播放列表')
  if (playbackMode !== 'shuffle') return rows
  const tracks = rows.filter(asset => !isLegacySentence(asset))
  if (!tracks.length) fail(409, '已选音频均为旧版分句。请勾选整轮录音或上传的 MP3 并保存，或切换为单曲循环。')
  return tracks
}

async function audioUsage(tx, tenantId) {
  const { rows } = await tx.query(`SELECT count(*)::int AS count,coalesce(sum(octet_length(bytes)),0)::bigint AS size
    FROM audio_assets WHERE tenant_id=$1`, [tenantId])
  return { count: rows[0].count, size: Number(rows[0].size) }
}

function fits(usage, bytes) {
  return usage.count < MAX_LIBRARY_ASSETS && usage.size + bytes <= MAX_TENANT_BYTES
}

async function insertAsset(tx, tenantId, roomId, { name, durationMs, bytes, key = null, stationaryGroupId = null, sentenceEndMs = null }) {
  const { rows } = await tx.query(`INSERT INTO audio_assets(id,tenant_id,name,mime,sample_rate,channels,duration_ms,bytes,stationary_tts_key,stationary_room_id,stationary_group_id,sentence_end_ms)
    VALUES($1,$2,$3,'audio/mpeg',16000,1,$4,$5,$6,$7,$8,$9) RETURNING ${FIELDS}`,
  [randomUUID(), tenantId, name, durationMs, bytes, key, key ? roomId : null, stationaryGroupId,
    Array.isArray(sentenceEndMs) && sentenceEndMs.length ? JSON.stringify(sentenceEndMs) : null])
  if (roomId) await tx.query('INSERT INTO room_audio_assets(tenant_id,room_id,asset_id) VALUES($1,$2,$3)', [tenantId,roomId,rows[0].id])
  return metadata(rows[0])
}

// The plan ID identifies one complete rewrite, including a refresh after URL expiry.
function stationaryRoundKey(roomId, planId) {
  return createHash('sha256').update(JSON.stringify([roomId, planId])).digest('hex')
}

export async function readStationaryRound(database, { tenantId, roomId, planId }) {
  return database.withTenant(tenantId, async tx => (await tx.query(
    'SELECT id,bytes FROM audio_assets WHERE tenant_id=$1 AND stationary_room_id=$2 AND stationary_tts_key=$3',
    [tenantId,roomId,stationaryRoundKey(roomId, planId)])).rows[0])
}

export async function saveStationaryAudio(database, { tenantId, roomId, stationaryGroupId, planId, iteration, bytes, durationMs, sentenceEndMs, signal }) {
  const key = stationaryRoundKey(roomId, planId)
  return database.withTenant(tenantId, async tx => {
    await tx.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [tenantId])
    await requireSet(tx, tenantId, roomId, { lock: true })
    signal?.throwIfAborted()
    const previous = await tx.query(`SELECT id FROM audio_assets WHERE tenant_id=$1 AND stationary_tts_key=$2`, [tenantId, key])
    if (previous.rows.length) return { assetId: previous.rows[0].id }

    const usage = await audioUsage(tx, tenantId)
    if (!fits(usage, bytes.length)) {
      const { rows } = await tx.query(`SELECT a.id,octet_length(a.bytes) AS size FROM audio_assets a
        JOIN room_audio_assets r ON r.tenant_id=a.tenant_id AND r.asset_id=a.id
        WHERE a.tenant_id=$1 AND r.room_id=$2 AND a.stationary_tts_key IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM room_flow_audio f WHERE f.tenant_id=a.tenant_id AND f.asset_id=a.id)
        AND NOT EXISTS (SELECT 1 FROM points p WHERE p.tenant_id=a.tenant_id AND p.audio_asset_id=a.id)
        ORDER BY a.created_at,a.id FOR UPDATE OF a`, [tenantId, roomId])
      const obsolete = []
      for (const row of rows) {
        obsolete.push(row.id)
        usage.count--
        usage.size -= row.size
        if (fits(usage, bytes.length)) break
      }
      if (!fits(usage, bytes.length)) return { warning: 'ROOM_AUDIO_POOL_FULL' }
      await tx.query('DELETE FROM audio_assets WHERE tenant_id=$1 AND id=ANY($2::uuid[])', [tenantId, obsolete])
    }
    const stamp = new Date().toISOString().replace(/:/g, '-')
    const asset = await insertAsset(tx, tenantId, roomId, { key, bytes, durationMs, stationaryGroupId, sentenceEndMs,
      name: `定点讲解-${stamp}-第${iteration}轮.mp3` })
    signal?.throwIfAborted()
    return { assetId: asset.id }
  })
}

export function boundedMultipart(request, _reply, payload, done) {
  if (!request.isMultipart()) return done(null, payload)
  let received = 0
  const limiter = new Transform({ transform(chunk, _encoding, callback) {
    received += chunk.length
    this.receivedEncodedLength = received
    if (received > MAX_REQUEST_BYTES) return callback(Object.assign(new Error('上传请求超过 50 MiB 限制'), { statusCode: 413 }))
    callback(null, chunk)
  } })
  // multipart consumes request.raw; drain the counter to avoid backpressure deadlock.
  limiter.on('error', error => payload.destroy(error))
  payload.on('error', error => limiter.destroy(error))
  payload.pipe(limiter).resume()
  done(null, payload)
}

function rangeFor(header, size) {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header)
  if (!match || (!match[1] && !match[2])) return false
  let start, end
  if (!match[1]) {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return false
    start = Math.max(0, size - suffix); end = size - 1
  } else {
    start = Number(match[1]); end = match[2] ? Number(match[2]) : size - 1
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) return false
    end = Math.min(end, size - 1)
  }
  return { start, end }
}
export async function assetPlaybackBytes(asset, signal) {
  const bytes = Buffer.isBuffer(asset.bytes) ? asset.bytes : Buffer.from(asset.bytes)
  return asset.generated ? correctGeneratedAudioOnset(bytes, signal) : bytes
}

async function sendAudio(request, reply, asset, disposition = 'inline') {
  const bytes = await assetPlaybackBytes(asset)
  const selection = rangeFor(request.headers.range, bytes.length)
  reply.header('Cache-Control', 'private, no-store')
    .header('Accept-Ranges', 'bytes').header('Content-Type', 'audio/mpeg')
    .header('Content-Disposition', `${disposition}; filename="audio.mp3"; filename*=UTF-8''${encodeURIComponent(asset.name).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`)
  if (selection === false) return reply.code(416).header('Content-Range', `bytes */${bytes.length}`).send()
  if (selection) {
    const { start, end } = selection
    return reply.code(206).header('Content-Range', `bytes ${start}-${end}/${bytes.length}`)
      .header('Content-Length', end - start + 1).send(bytes.subarray(start, end + 1))
  }
  return reply.header('Content-Length', bytes.length).send(bytes)
}

/** Private assets; the only non-session read is a short-lived signed device URL. */
export async function registerAssets(app, { signingKey, origin } = {}) {
  const key = Buffer.isBuffer(signingKey) ? signingKey : Buffer.from(signingKey || '')
  if (key.length < 32) throw new Error('Audio signing key must contain at least 32 bytes')
  if (new URL(origin).origin !== origin) throw new Error('Audio origin must be an exact origin')
  const sign = (owner, assetId, expires) => createHmac('sha256', key)
    .update(`livecast-audio-v1\n${owner}\n${assetId}\n${expires}`).digest('hex')
  let activeUploads = 0
  const uploadsByTenant = new Map()
  await app.register(multipart, { limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 0, parts: 1,
    fieldNameSize: 64, fieldSize: 0, headerPairs: 16 }, throwFileSizeLimit: true })

  for(const collection of [
    {path:'/api/v1/assets'},
    {path:'/api/v1/rooms/:roomId/assets',room:true},
    {path:'/api/v1/admin/customers/:tenantId/sets/:roomId/assets',room:true,admin:true},
  ]){
    const path=collection.path
    async function collectionIdentity(request){
      if(collection.admin)await requirePlatformAdmin(app.database,request.auth.userId)
      return {tenantId:collection.admin?id(request.params.tenantId):request.auth.tenantId,
        roomId:collection.room?id(request.params.roomId):null}
    }
    async function collectionScope(request,callback){
      const {tenantId,roomId}=await collectionIdentity(request)
      return app.database.withTenant(tenantId,async tx=>{
        if(collection.admin)await requirePlatformAdmin(tx,request.auth.userId)
        if(roomId)await requireSet(tx,tenantId,roomId)
        return callback(tx,tenantId,roomId)
      })
    }
  app.post(path, { config: { allowMultipart: true, rateLimit: { max: 10, timeWindow: '1 minute' } },
    onRequest: noStore, preParsing: boundedMultipart }, async (request, reply) => {
    if (!request.isMultipart()) fail(415, '请使用 multipart/form-data 上传 MP3 文件')
    const declaredSize = Number(request.headers['content-length'])
    if (Number.isFinite(declaredSize) && declaredSize > MAX_REQUEST_BYTES) fail(413, '上传请求超过 50 MiB 限制')
    const { tenantId } = await collectionIdentity(request)
    const ownUploads = uploadsByTenant.get(tenantId) || 0
    if (activeUploads >= 4 || ownUploads >= 2) fail(429, '上传任务繁忙，请稍后重试')
    activeUploads++; uploadsByTenant.set(tenantId, ownUploads + 1)
    try {
      let file
      for await (const part of request.parts()) {
        if (part.type !== 'file') fail(400, '上传仅接受一个 file 文件字段')
        const buffer = await part.toBuffer()
        if (part.fieldname !== 'file') fail(400, '上传字段名称必须为 file')
        if (file) fail(400, '每次只能上传一个文件')
        file = { buffer, name: part.filename, mime: part.mimetype }
      }
      if (!file?.buffer.length) fail(400, '请选择 MP3 文件')
      if (typeof file.name !== 'string' || file.name.length > 160 || /[\x00-\x1f\x7f/\\]/.test(file.name)
        || !/\.mp3$/i.test(file.name) || file.mime !== 'audio/mpeg') fail(400, '仅接受名称有效且 MIME 类型为 audio/mpeg 的 MP3 文件')
      let format
      try { ({ format } = await parseBuffer(file.buffer, { mimeType: 'audio/mpeg', size: file.buffer.length }, { duration: true, skipCovers: true })) }
      catch { fail(400, '文件不是可识别的 MP3 音频') }
      if (format.container !== 'MPEG' || !/^MPEG [12](?:\.5)? Layer 3$/.test(format.codec || '') || format.hasVideo
        || format.sampleRate !== 16000 || format.numberOfChannels !== 1 || !Number.isFinite(format.duration)
        || format.duration <= 0 || format.duration > 60) fail(400, '音频须为 MP3、16 kHz、单声道，时长不超过 60 秒')
      // Decoding takes ~100ms for a 60s file; do it before taking the tenant lock.
      const durationMs = Math.ceil(format.duration * 1000)
      const sentenceEndMs = await detectSentenceBoundaries(file.buffer, { durationMs })
      const asset = await collectionScope(request, async (tx, owner, roomId) => {
        await tx.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [owner])
        if(roomId)await requireSet(tx,owner,roomId,{lock:true})
        if (!fits(await audioUsage(tx, owner), file.buffer.length)) fail(409, '音频库已达 1000 个文件或 1 GiB 上限')
        return insertAsset(tx, owner, roomId, { name: file.name, bytes: file.buffer, durationMs, sentenceEndMs })
      })
      return reply.code(201).send({ asset })
    } finally {
      activeUploads--
      const remaining = (uploadsByTenant.get(tenantId) || 1) - 1
      if (remaining) uploadsByTenant.set(tenantId, remaining)
      else uploadsByTenant.delete(tenantId)
    }
  })
  app.get(path, { onRequest: noStore }, request => collectionScope(request, async (tx, tenantId, roomId) => ({
    assets: (await tx.query(`SELECT ${FIELDS} FROM audio_assets WHERE tenant_id=$1
      ${roomId?'AND id IN (SELECT asset_id FROM room_audio_assets WHERE tenant_id=$1 AND room_id=$2)':''}
      ORDER BY created_at DESC,id`,roomId?[tenantId,roomId]:[tenantId])).rows.map(metadata),
  })))
  app.delete(`${path}/:id`, { onRequest: noStore }, async request => {
    if(collection.room){
      await collectionIdentity(request)
      object(request.body??{},['currentPassword'])
    }
    const changes=[]
    let boardRoom
    const result=await collectionScope(request, async (tx, tenantId, roomId) => {
      const assetId=id(request.params.id)
      // Same tenant -> rooms -> asset lock order as uploads/program updates.
      await tx.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE',[tenantId])
      if(roomId)await requireSet(tx,tenantId,roomId,{lock:true})
      await tx.query('SELECT id FROM rooms WHERE tenant_id=$1 ORDER BY id FOR UPDATE',[tenantId])
      if(roomId&&!(await tx.query('SELECT asset_id FROM room_audio_assets WHERE tenant_id=$1 AND room_id=$2 AND asset_id=$3',[tenantId,roomId,assetId])).rows.length)fail(404,'未找到此音频')
      const asset=(await tx.query('SELECT stationary_room_id FROM audio_assets WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenantId,assetId])).rows[0]
      if(!asset)fail(404,'未找到此音频')
      if(asset.stationary_room_id)boardRoom={tenantId,roomId:asset.stationary_room_id}
      if(!roomId&&(await tx.query('SELECT asset_id FROM room_audio_assets WHERE tenant_id=$1 AND asset_id=$2',[tenantId,assetId])).rows.length)fail(409,'直播间音频须通过对应直播间的音频管理入口删除')
      const affected=(await tx.query('SELECT DISTINCT room_id FROM room_flow_audio WHERE tenant_id=$1 AND asset_id=$2',[tenantId,assetId])).rows
      for(const item of affected){
        const program=(await tx.query('SELECT revision FROM room_programs WHERE tenant_id=$1 AND room_id=$2',[tenantId,item.room_id])).rows[0]
        if(Number(program?.revision??0)>=Number.MAX_SAFE_INTEGER)fail(409,'版本上限，请联系平台')
      }
      await tx.query('DELETE FROM room_flow_audio WHERE tenant_id=$1 AND asset_id=$2',[tenantId,assetId])
      // Keep an explicitly selected MP3 route when the last file is removed:
      // it becomes unready and must never silently fall back to paid TTS.
      for(const item of affected){
        await tx.query('UPDATE room_programs SET revision=revision+1 WHERE tenant_id=$1 AND room_id=$2',[tenantId,item.room_id])
        changes.push({tenantId,roomId:item.room_id})
      }
      await tx.query('UPDATE points SET audio_asset_id=NULL,updated_at=now() WHERE tenant_id=$1 AND audio_asset_id=$2',[tenantId,assetId])
      await tx.query('DELETE FROM room_audio_assets WHERE tenant_id=$1 AND asset_id=$2',[tenantId,assetId])
      await tx.query('DELETE FROM audio_assets WHERE tenant_id=$1 AND id=$2',[tenantId,assetId])
      return {ok:true}
    })
    for(const change of changes)app.onRoomProgramChanged?.(change)
    if(boardRoom)await app.robotRuntime?.refreshBoardPoints?.(boardRoom)
    return result
  })
  for (const action of collection.room ? ['content', 'download'] : ['content']) {
    app.get(`${path}/:id/${action}`, { onRequest: noStore }, async (request, reply) => {
      const asset = await collectionScope(request, async (tx, tenantId, roomId) => (await tx.query(`SELECT name,bytes,stationary_tts_key IS NOT NULL AS generated FROM audio_assets WHERE tenant_id=$1 AND id=$2 ${roomId?'AND EXISTS(SELECT 1 FROM room_audio_assets WHERE tenant_id=$1 AND room_id=$3 AND asset_id=$2)':''}`, roomId?[tenantId,id(request.params.id),roomId]:[tenantId,id(request.params.id)])).rows[0])
      if (!asset) fail(404, '未找到此音频')
      return sendAudio(request, reply, asset, action === 'download' ? 'attachment' : 'inline')
    })
  }
  }
  app.post('/api/v1/assets/:id/playback-url', { onRequest: noStore }, async request => {
    object(request.body, [])
    const assetId = id(request.params.id)
    const exists = await scoped(app, request, async (tx, tenantId) => (await tx.query('SELECT id FROM audio_assets WHERE tenant_id=$1 AND id=$2', [tenantId, assetId])).rows.length)
    if (!exists) fail(404, '未找到此音频')
    const owner = request.auth.tenantId, expires = Date.now() + URL_LIFETIME_MS
    return { url: `${origin}/media/${assetId}?${new URLSearchParams({ owner, expires: String(expires), signature: sign(owner, assetId, expires) })}`, expiresAt: expires }
  })
  app.get('/media/:id', { onRequest: noStore }, async (request, reply) => {
    const { owner, expires, signature } = request.query
    const assetId = request.params.id, expiry = Number(expires), now = Date.now()
    if (!UUID.test(assetId) || typeof owner !== 'string' || !UUID.test(owner) || typeof expires !== 'string'
      || !/^\d{13}$/.test(expires) || !Number.isSafeInteger(expiry) || expiry <= now || expiry > now + 15 * 60 * 1000
      || typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)) fail(404, '音频链接无效或已过期')
    const expected = sign(owner, assetId, expires)
    if (!timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'))) fail(404, '音频链接无效或已过期')
    const asset = await app.database.withTenant(owner, async tx => (await tx.query('SELECT name,bytes,stationary_tts_key IS NOT NULL AS generated FROM audio_assets WHERE tenant_id=$1 AND id=$2', [owner, assetId])).rows[0])
    if (!asset) fail(404, '音频链接无效或已过期')
    return sendAudio(request, reply, asset)
  })
  app.put('/api/v1/rooms/:roomId/points/:id/audio', { onRequest: noStore }, async request => {
    object(request.body, ['assetId'], ['assetId'])
    const assetId = request.body.assetId === null ? null : id(request.body.assetId)
    return scoped(app, request, async (tx, tenantId) => {
      if (assetId) {
        const asset = await tx.query(`SELECT id FROM audio_assets WHERE tenant_id=$1 AND id=$2
          AND (stationary_room_id IS NULL OR stationary_room_id=$3) FOR KEY SHARE`, [tenantId, assetId, id(request.params.roomId)])
        if (!asset.rows.length) fail(404, '未找到此音频')
      }
      const result = await tx.query('UPDATE points SET audio_asset_id=$1,updated_at=now() WHERE tenant_id=$2 AND room_id=$3 AND id=$4 RETURNING id,audio_asset_id',
        [assetId, tenantId, id(request.params.roomId), id(request.params.id)])
      if (!result.rows.length) fail(404, '未找到此点位')
      return { point: { id: result.rows[0].id, audioAssetId: result.rows[0].audio_asset_id } }
    })
  })
}
