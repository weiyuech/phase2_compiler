import { normalizeLiveUrl } from './runtime/live-platforms.js'
export function fail(statusCode, message) { throw Object.assign(new Error(message), { statusCode }) }
export function object(value, allowed, required = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, '请求必须为 JSON 对象')
  if (Object.keys(value).some(key => !allowed.includes(key))) fail(400, '请求包含不支持的字段')
  if (required.some(key => !(key in value))) fail(400, '缺少必填字段')
  return value
}
export function text(value, label, max, { empty = false, trim = true } = {}) {
  if (typeof value !== 'string') fail(400, `${label}必须是文本`)
  const result = trim ? value.trim() : value
  if ((!empty && !result) || result.length > max) fail(400, `${label}长度无效`)
  return result
}
export function id(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) fail(404, '未找到此记录')
  return value
}
export function choice(value, allowed, label) {
  if (!allowed.includes(value)) fail(400, `${label}无效`)
  return value
}
export function liveUrl(value = '') {
  const result = text(value, '直播间地址', 2048, { empty: true })
  if (!result) return ''
  try { return normalizeLiveUrl(result) } catch {
    fail(400, '请输入抖音或快手的直播间地址，例如 https://live.douyin.com/123456789 或 https://live.kuaishou.com/u/PLX213015')
  }
}
