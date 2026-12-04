import { isIP } from 'node:net'

// Everything that differs between live platforms lives here: how a pasted link is
// normalized, which hosts the egress allowlist may reach, and which DOM nodes hold
// the chat. The collector, the worker and the UI only ask this module.
const DOUYIN_SUFFIXES = ['douyin.com', 'douyinstatic.com', 'douyincdn.com', 'byteimg.com',
  'bytedance.com', 'ibytedtos.com', 'bytecdn.cn', 'snssdk.com', 'pstatp.com', 'zijieapi.com',
  'bytednsdoc.com', 'bytetos.com', 'bytescm.com', 'bytegoofy.com', 'applogcdn.com',
  'ibytedapm.com', 'bytetcc.com', 'douyinpic.com', 'yhgfb-cn-static.com', 'bytegecko.com',
  'byted-static.com']

// Observed 2026-11-21 on live.kuaishou.com: the room shell, its media and game CDNs,
// the log/verification endpoints and the emoji CDN. Empirical, like the Douyin list.
const KUAISHOU_SUFFIXES = ['kuaishou.com', 'kuaishouzt.cn', 'wsbkwai.com', 'kskwai.com',
  'yximgs.com', 'gifshow.com', 'ksapisrv.com', 'kwimgs.com', 'kwaicdn.com', 'kspkg.com']

function douyinRoom(value) {
  const candidate = /^\d{5,25}$/.test(value) ? `https://live.douyin.com/${value}` : value
  let url
  try { url = new URL(candidate) } catch { throw new TypeError('INVALID_LIVE_URL') }
  if (url.protocol !== 'https:' || url.hostname !== 'live.douyin.com' || url.port || url.username ||
      url.password || !/^\/\d{5,25}\/?$/.test(url.pathname) || url.search || url.hash) throw new TypeError('INVALID_LIVE_URL')
  return `https://live.douyin.com/${url.pathname.split('/')[1]}`
}

function kuaishouRoom(value) {
  let url
  try { url = new URL(value) } catch { throw new TypeError('INVALID_LIVE_URL') }
  if (url.protocol !== 'https:' || url.hostname !== 'live.kuaishou.com' || url.port || url.username ||
      url.password || !/^\/u\/[A-Za-z0-9_-]{2,64}\/?$/.test(url.pathname)) throw new TypeError('INVALID_LIVE_URL')
  return `https://live.kuaishou.com/u/${url.pathname.split('/')[2]}`
}

function samePath(pageUrl, targetUrl, hostname) {
  try {
    const page = new URL(pageUrl), target = new URL(targetUrl)
    if (page.protocol !== 'https:' || page.hostname !== hostname || page.port || page.username || page.password) return false
    return page.pathname.replace(/\/+$/, '') === target.pathname.replace(/\/+$/, '')
  } catch { return false }
}

export const LIVE_PLATFORMS = Object.freeze({
  douyin: Object.freeze({
    key: 'douyin',
    label: '抖音',
    host: 'live.douyin.com',
    example: 'https://live.douyin.com/123456789',
    transport: 'websocket',
    // Decoded from the room's own protobuf stream: the sender's honour level and
    // the room fan-club level. Both are real filters, not decoration.
    levels: Object.freeze({ honor: true, fan: true }),
    suffixes: Object.freeze(DOUYIN_SUFFIXES),
    normalize: douyinRoom,
    sameRoom: (pageUrl, targetUrl) => samePath(pageUrl, targetUrl, 'live.douyin.com'),
    selectors: Object.freeze({
      list: '[class*="webcast-chatroom___list"]',
      item: 'div[data-index]',
      wrapper: '[class*="webcast-chatroom___item-wrapper"]',
      nickname: '', content: '',
      fingerprintAttr: 'data-index', fingerprintParent: false,
    }),
  }),
  kuaishou: Object.freeze({
    key: 'kuaishou',
    label: '快手',
    host: 'live.kuaishou.com',
    example: 'https://live.kuaishou.com/u/PLX213015',
    transport: 'dom',
    // Measured 2026-11-22 across five live rooms: a chat row is exactly
    // "昵称：内容", with no level, honour or fan-club markup anywhere on the page,
    // and the page opens no WebSocket. So no level can be read for this platform.
    levels: Object.freeze({ honor: false, fan: false }),
    suffixes: Object.freeze(KUAISHOU_SUFFIXES),
    normalize: kuaishouRoom,
    sameRoom: (pageUrl, targetUrl) => samePath(pageUrl, targetUrl, 'live.kuaishou.com'),
    // The chat is a virtual list: rows are .comment-cell and the wrapper above each
    // row carries data-id. Text arrives as "昵称：内容", which the generic parser reads.
    selectors: Object.freeze({
      list: '.virt-list__client',
      item: '.comment-cell',
      wrapper: '',
      nickname: '', content: '',
      fingerprintAttr: 'data-id', fingerprintParent: true,
    }),
  }),
})

export const LIVE_PLATFORM_LIST = Object.freeze(Object.values(LIVE_PLATFORMS))

export function platformForUrl(value) {
  try {
    const host = new URL(value).hostname
    return LIVE_PLATFORM_LIST.find(platform => platform.host === host) || null
  } catch { return null }
}

/**
 * Which audience levels a room's platform actually publishes. An unknown or empty
 * link reports none: filtering on a level that can never arrive would discard every
 * comment, which is worse than not filtering.
 */
export function platformLevels(value) {
  const platform = platformForUrl(value)
  return { honor: platform?.levels.honor === true, fan: platform?.levels.fan === true }
}

export function platformTransport(value) {
  return platformForUrl(value)?.transport || null
}

/** Accepts a full link (or a bare Douyin room number) and returns the canonical room URL. */
export function normalizeLiveUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) throw new TypeError('INVALID_LIVE_URL')
  const trimmed = value.trim()
  if (!trimmed) throw new TypeError('INVALID_LIVE_URL')
  if (/^\d{5,25}$/.test(trimmed)) return LIVE_PLATFORMS.douyin.normalize(trimmed)
  const platform = platformForUrl(trimmed)
  if (!platform) throw new TypeError('INVALID_LIVE_URL')
  return platform.normalize(trimmed)
}

export function isSameRoomPage(pageUrl, targetUrl) {
  const platform = platformForUrl(targetUrl)
  return platform ? platform.sameRoom(pageUrl, targetUrl) : false
}

export function platformSuffixes() {
  return LIVE_PLATFORM_LIST.flatMap(platform => platform.suffixes)
}

/** True for a host the allowlist may tunnel to. Used by both the page filter and egress. */
export function allowedPlatformUrl(value, { websocket = false } = {}) {
  try {
    const url = new URL(value)
    if (url.protocol !== (websocket ? 'wss:' : 'https:') || url.username || url.password || url.port || isIP(url.hostname)) return false
    return LIVE_PLATFORM_LIST.some(platform => platform.suffixes.some(domain =>
      url.hostname === domain || url.hostname.endsWith(`.${domain}`)))
  } catch { return false }
}

export function isPublicAddress(address) {
  const family = isIP(address)
  if (family === 4) {
    const [a, b] = address.split('.').map(Number)
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && [0, 88, 168].includes(b)) ||
      (a === 100 && b >= 64 && b <= 127) || (a === 198 && [18, 19, 51].includes(b)) || (a === 203 && b === 0))
  }
  // Conservative IPv6: only global unicast 2000::/3; exclude documentation ranges.
  if (family === 6) return /^[23][0-9a-f]{0,3}:/i.test(address) && !/^2001:db8:/i.test(address)
  return false
}
