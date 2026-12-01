import { gunzip } from 'node:zlib'
import { promisify } from 'node:util'

const unzip = promisify(gunzip)
const utf8 = new TextDecoder('utf-8', { fatal: true })
export const DOUYIN_FRAME_LIMITS = Object.freeze({ frameBytes: 1024 * 1024,
  expandedBytes: 4 * 1024 * 1024, fields: 8192, messages: 128, messageBytes: 256 * 1024 })

// Explicit schema subset, consulted 2026-11-06; not an official Douyin contract.
// https://github.com/opedium/douyin-live-proto/blob/master/douyin_live.proto
// PushFrame 6=payload_encoding,7=payload_type,8=payload; Response 1=messages;
// Message 1=method,2=payload,3=msg_id; ChatMessage 1=common,2=user,3=content;
// Common 1=method,2=msg_id,3=room_id,4=create_time (seconds); User 1=id,3=nickname.
// Real frames observed 2026-11-06 (room 339638082961) differ from the reference:
// payload_type is "msg" for data and "hb" for heartbeat (never "pb"), field 6 carries
// "pb" as a label rather than a compression name, and actual compression is gzip
// (1f 8b magic) on the payload. Compression is therefore detected from the bytes.
// Other variants remain unsupported until accompanied by schema and real frame evidence.
const PUSH = { 6: 2, 7: 2, 8: 2 }, RESPONSE = { 1: 'repeated' }
const MESSAGE = { 1: 2, 2: 2, 3: 0 }, CHAT = { 1: 2, 2: 2, 3: 2 }
const COMMON = { 1: 2, 2: 0, 3: 0, 4: 0 }
const USER = { 1: 0, 3: 2, 21: 'repeated', 23: 2, 24: 2, 61: 'repeated' }
const IMAGE = { 1: 'repeated', 6: 0, 8: 2 }
// User.pay_grade.level and fans_club.data.level. Never use a preferred badge
// belonging to another host, the generic User.level, or a number in a nickname.
function observedLevel(read) {
  try {
    const value = read()
    return typeof value === 'bigint' && value <= 100n ? Number(value) : undefined
  } catch { return undefined }
}

// Current chat senders can omit PayGrade.level while displaying the same
// honor image in User.badge_image_list (21), its duplicate (61), and
// PayGrade.new_im_icon_with_level (19). The last has no ImageContent.level.
function collectHonorLevels(bytes, levels, budget) {
  try {
    const image = readFields(bytes, IMAGE, budget)
    if (image.get(6) !== 1n) return
    const contentLevel = observedLevel(() => nested(image, 8, { 3: 0 }, budget).get(3))
    if (contentLevel !== undefined) levels.add(contentLevel)
    for (const url of image.get(1) || []) {
      if (url.length > 2048) continue
      const address = utf8.decode(url)
      if (!/^https?:\/\//i.test(address)) continue
      const path = new URL(address).pathname
      const match = /\/new_user_grade_level_v1_(\d{1,3})\.png(?:~[^/]*)?$/.exec(path)
      if (match && Number(match[1]) <= 100) levels.add(Number(match[1]))
    }
  } catch { /* An unreadable optional badge leaves the comment usable. */ }
}

function senderHonorLevel(user, budget) {
  let grade
  try { grade = nested(user, 23, { 6: 0, 19: 2 }, budget, false) } catch { /* Try sender badges. */ }
  const direct = observedLevel(() => grade?.get(6))
  if (direct !== undefined) return direct
  const levels = new Set()
  for (const number of [21, 61]) {
    for (const bytes of user.get(number) || []) {
      collectHonorLevels(bytes, levels, budget)
    }
  }
  if (grade?.has(19)) collectHonorLevels(grade.get(19), levels, budget)
  if (levels.size === 1) return levels.values().next().value
}

function roomFanLevel(user, budget) {
  try {
    const club = nested(user, 24, { 1: 2 }, budget)
    const data = nested(club, 1, { 2: 0, 3: 0, 4: 2, 6: 0 }, budget)
    const direct = observedLevel(() => data.get(2))
    if (direct !== undefined || data.has(2)) return direct
    if (data.get(3) !== 1n || !positiveId(data.get(6))) return
    // Live room members at levels 1 and 13 carried their actual level in the
    // current club's own badge URI at icon map key 2. The alternate styles
    // and the badges worn in other hosts' rooms have different semantics.
    const badge = nested(data, 4, { 1: 'repeated' }, budget)
    const levels = new Set()
    for (const bytes of badge.get(1) || []) {
      const entry = readFields(bytes, { 1: 0, 2: 2 }, budget)
      if (entry.get(1) !== 2n) continue
      const image = nested(entry, 2, { 2: 2 }, budget)
      const uri = stringField(image, 2, 512)
      const match = /^(?:[\w.-]+\/)*fansclub_level_v6_(\d{1,3})\.png$/.exec(uri)
      if (match && Number(match[1]) <= 100) levels.add(Number(match[1]))
    }
    if (levels.size === 1) return levels.values().next().value
  } catch { /* Missing or unreadable club metadata leaves its level unknown. */ }
}
function reject(code = 'MALFORMED_FRAME') { throw new Error(code) }

// Iterative, non-recursive protobuf reader. Only named fields are retained;
// unknown fields are skipped by wire type, never interpreted as guessed IDs.
function readFields(bytes, schema, budget) {
  let offset = 0
  const fields = new Map()
  function varint() {
    let value = 0n
    for (let i = 0; i < 10; i++) {
      if (offset >= bytes.length) reject()
      const byte = bytes[offset++]
      if (i === 9 && byte > 1) reject()
      value |= BigInt(byte & 127) << BigInt(i * 7)
      if (!(byte & 128)) return value
    }
    reject()
  }
  while (offset < bytes.length) {
    if (--budget.remaining < 0) reject('FIELD_LIMIT')
    const tag = varint()
    if (tag > 0xffffffffn) reject()
    const number = Number(tag >> 3n), wire = Number(tag & 7n)
    if (!number) reject()
    const expected = schema[number]
    if (expected !== undefined && wire !== (expected === 'repeated' ? 2 : expected)) reject()
    let value
    if (wire === 0) value = varint()
    else if (wire === 2) {
      const length = varint()
      if (length > BigInt(bytes.length - offset)) reject()
      value = bytes.subarray(offset, offset + Number(length))
      offset += Number(length)
    } else if (wire === 1 || wire === 5) {
      offset += wire === 1 ? 8 : 4
      if (offset > bytes.length) reject()
    } else reject() // Obsolete groups and invalid wire types are unsupported.
    if (expected === undefined) continue
    if (expected === 'repeated') {
      const values = fields.get(number) || []
      if (values.length >= DOUYIN_FRAME_LIMITS.messages) reject('MESSAGE_LIMIT')
      values.push(value)
      fields.set(number, values)
    } else {
      if (fields.has(number)) reject() // Fail closed on ambiguous singular fields.
      fields.set(number, value)
    }
  }
  return fields
}
function stringField(fields, number, maxBytes, required = false) {
  const bytes = fields.get(number)
  if (bytes === undefined) { if (required) reject(); return '' }
  if (bytes.length > maxBytes) reject('TEXT_LIMIT')
  return utf8.decode(bytes)
}
function nested(fields, number, schema, budget, required = true) {
  const bytes = fields.get(number)
  if (!bytes) { if (required) reject(); return new Map() }
  return readFields(bytes, schema, budget)
}
function positiveId(value) { return typeof value === 'bigint' && value > 0n ? value.toString() : null }

/** Does not open sockets, sign requests, send ACKs, persist frames, or fabricate IDs.
 * The official browser page owns its connection and normal heartbeat/ACK traffic.
 * Returns only normalized comments with platform IDs; scope is supplied separately.
 */
export async function decodeDouyinFrame(payload, { platformRoomId, startedAt = 0 } = {}) {
  const ignored = reason => ({ status: 'ignored', reason, comments: [] })
  if (!Buffer.isBuffer(payload)) return ignored('BINARY_FRAME_REQUIRED')
  if (!payload.length || payload.length > DOUYIN_FRAME_LIMITS.frameBytes) return ignored('FRAME_LIMIT')
  if (!/^\d{1,25}$/.test(platformRoomId || '') || !Number.isFinite(startedAt)) return ignored('ROOM_CONTEXT_REQUIRED')
  try {
    const budget = { remaining: DOUYIN_FRAME_LIMITS.fields }
    const push = readFields(payload, PUSH, budget)
    const type = stringField(push, 7, 32, true)
    if (type === 'hb') return ignored('HEARTBEAT')
    if (type !== 'msg') return ignored('UNSUPPORTED_PAYLOAD_TYPE')
    const encoding = stringField(push, 6, 32, false)
    let bytes = push.get(8)
    if (!bytes?.length) return ignored('EMPTY_PAYLOAD')
    if (bytes.length > DOUYIN_FRAME_LIMITS.expandedBytes) return ignored('EXPANDED_LIMIT')
    // Trust the bytes, not the label: real frames label field 6 "pb" while the payload
    // is gzip. The expanded-size cap still bounds decompression.
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
      bytes = await unzip(bytes, { maxOutputLength: DOUYIN_FRAME_LIMITS.expandedBytes })
    } else if (encoding && encoding !== 'none' && encoding !== 'pb') return ignored('UNSUPPORTED_ENCODING')
    if (bytes.length > DOUYIN_FRAME_LIMITS.expandedBytes) return ignored('EXPANDED_LIMIT')
    const response = readFields(bytes, RESPONSE, budget)
    const comments = []
    let unsupportedMessages = 0, rejectedComments = 0
    for (const messageBytes of response.get(1) || []) {
      if (messageBytes.length > DOUYIN_FRAME_LIMITS.messageBytes) reject('MESSAGE_LIMIT')
      const message = readFields(messageBytes, MESSAGE, budget)
      if (stringField(message, 1, 128, true) !== 'WebcastChatMessage') { unsupportedMessages++; continue }
      const chat = nested(message, 2, CHAT, budget)
      const common = nested(chat, 1, COMMON, budget)
      const commonMethod = stringField(common, 1, 128)
      const envelopeId = positiveId(message.get(3)), commonId = positiveId(common.get(2))
      const eventId = envelopeId || commonId
      const seconds = common.get(4)
      // Real frames observed 2026-11-06 carry no Common.create_time at all, and the
      // envelope msg_id differs from Common.msg_id by design. Requiring equality or a
      // server timestamp rejected every live comment on an active room. A server
      // timestamp is still used for the age check when present; otherwise receipt time
      // is used, which is only an ordering hint, never a claim about the platform clock.
      const serverTime = typeof seconds === 'bigint' && seconds <= BigInt(Math.floor(Number.MAX_SAFE_INTEGER / 1000))
        ? Number(seconds) * 1000 : 0
      const occurredAt = serverTime || Date.now()
      if (!eventId || (commonMethod && commonMethod !== 'WebcastChatMessage') ||
          positiveId(common.get(3)) !== platformRoomId ||
          (serverTime && serverTime < Math.floor(startedAt / 1000) * 1000)) { rejectedComments++; continue }
      const text = stringField(chat, 3, 8000, true).trim()
      if (!text || text.length > 2000) { rejectedComments++; continue }
      const user = nested(chat, 2, USER, budget, false)
      const honorLevel = senderHonorLevel(user, budget)
      const fanLevel = roomFanLevel(user, budget)
      if (budget.remaining < 0) reject('FIELD_LIMIT')
      comments.push({ eventId, source: 'websocket', text,
        ...(honorLevel !== undefined && {honorLevel}), ...(fanLevel !== undefined && {fanLevel}),
        nickname: stringField(user, 3, 400).slice(0, 100),
        userId: positiveId(user.get(1)), occurredAt })
    }
    return { status: 'decoded', comments, unsupportedMessages, rejectedComments }
  } catch {
    // No binary payload, URLs with tokens, or user content in diagnostic errors.
    return ignored('INVALID_OR_OVERSIZE_FRAME')
  }
}
