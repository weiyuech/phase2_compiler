import { lookup } from 'node:dns/promises'
import { allowedPlatformUrl, isPublicAddress, isSameRoomPage, normalizeLiveUrl, platformForUrl } from './live-platforms.js'

export { allowedPlatformUrl, isPublicAddress }
// Selectors now live with each platform in live-platforms.js; the observer below is
// shared, and only needs to know which attribute identifies a row.
export async function publicPlatformRequest(value, { websocket = false, resolve = lookup } = {}) {
  if (!allowedPlatformUrl(value, { websocket })) return false
  try {
    const results = await resolve(new URL(value).hostname, { all: true, verbatim: true })
    return results.length > 0 && results.every(entry => isPublicAddress(entry.address))
  } catch { return false }
}

/** Runs inside the page. No OCR, video capture, input events, or platform API signing. */
export function observeChatDom({ selectors, binding, pageSession }) {
  const list = document.querySelector(selectors.list)
  if (!list) return { status: 'selector-missing' }
  const seen = new Map()
  const maxSeen = 2000
  let sequence = 0
  const read = item => {
    const wrapper = (selectors.wrapper && item.querySelector(selectors.wrapper)) || item
    const full = (wrapper.textContent || '').replace(/\s+/g, ' ').trim()
    if (!full) return null
    let nickname = selectors.nickname ? wrapper.querySelector(selectors.nickname)?.textContent?.trim() : ''
    let text = selectors.content ? wrapper.querySelector(selectors.content)?.textContent?.trim() : ''
    // Conservative extraction: unknown rows without a nickname/text separator are ignored.
    if (!text) {
      const match = full.match(/^(.{1,100}?)\s*[:：]\s*(.+)$/u)
      if (!match) return null
      nickname = nickname || match[1]
      text = match[2]
    }
    // A virtual list may recycle the row element, so identity comes from the
    // platform's own row attribute (Douyin: data-index, Kuaishou: wrapper data-id).
    const owner = selectors.fingerprintParent ? item.parentElement : item
    const key = owner?.getAttribute(selectors.fingerprintAttr || 'data-index') || ''
    return { nickname: nickname || '', text: text.slice(0, 2000),
      fingerprint: `${key}:${full.slice(0, 2200)}` }
  }
  const remember = (fingerprint) => {
    seen.set(fingerprint, Date.now())
    while (seen.size > maxSeen) seen.delete(seen.keys().next().value)
  }
  // Existing visible rows are history, not new live comments.
  list.querySelectorAll(selectors.item).forEach(item => { const row = read(item); if (row) remember(row.fingerprint) })
  let scheduled = false
  const scan = () => {
    scheduled = false
    for (const item of list.querySelectorAll(selectors.item)) {
      const row = read(item)
      if (!row || seen.has(row.fingerprint)) continue
      remember(row.fingerprint)
      // DOM IDs are local to this page session, never claimed to be platform msg_id.
      const event = { eventId: `dom:${pageSession}:${++sequence}`, source: 'dom', text: row.text,
        nickname: row.nickname, occurredAt: Date.now() }
      Promise.resolve(window[binding](event)).catch(() => {})
    }
  }
  const observer = new MutationObserver(() => {
    if (!scheduled) { scheduled = true; queueMicrotask(scan) }
  })
  observer.observe(list, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-index'] })
  window.__livecastDomCollector = { stop: () => observer.disconnect(), connected: () => list.isConnected }
  return { status: 'watching' }
}

/** One anonymous browser/context per collection session. It intentionally has no cookie input.
 * Production worker must additionally deny private/metadata networks at the OS egress layer:
 * browser DNS resolution cannot be pinned by request interception alone (DNS rebinding).
 */
export class PublicWebCollector {
  constructor({ scope, pipeline, onStatus = () => {}, selectors = {}, browserFactory, navigationTimeoutMs = 25000,
    selectorTimeoutMs = 15000, checkRequest = publicPlatformRequest } = {}) {
    if (!pipeline || !scope) throw new TypeError('scope and pipeline are required')
    Object.assign(this, { scope, pipeline, onStatus, browserFactory, navigationTimeoutMs, selectorTimeoutMs, checkRequest })
    this.selectorOverrides = selectors
    this.selectors = {}
    this.platform = null
    this.browser = null
    this.context = null
    this.page = null
    this.source = null
    this.stopped = true
    this.operation = 0
    // Hosts rejected by the egress allowlist. Douyin moves CDNs from time to time; without
    // this, the only symptom is "no chat socket" and the cause has to be rediscovered by
    // hand. Bounded and host-only: never URLs, query strings or user content.
    this.blockedHosts = new Map()
  }
  _status(status, detail) { try { this.onStatus({ tenantId: this.scope.tenantId, roomId: this.scope.roomId, status, detail }) } catch {} }
  async start(value) {
    const url = normalizeLiveUrl(value)
    this.platform = platformForUrl(url)
    if (!this.platform) throw new TypeError('INVALID_LIVE_URL')
    this.selectors = { ...this.platform.selectors, ...this.selectorOverrides }
    await this.stop()
    const operation = ++this.operation
    this.stopped = false
    this.blockedHosts.clear()
    this.source = this.pipeline.startSource(this.scope)
    const source = this.source
    const current = () => !this.stopped && this.operation === operation
    this._status('connecting')
    try {
      if (!await this.checkRequest(url)) throw new Error('PUBLIC_NETWORK_REQUIRED')
      const factory = this.browserFactory || (async () => {
        const { chromium } = await import('playwright')
        return chromium.launch({ headless: true, chromiumSandbox: true })
      })
      const browser = await factory()
      if (!current()) { await browser.close(); return { status: 'stopped' } }
      this.browser = browser
      // Playwright's default UA advertises "HeadlessChrome", and Douyin's web app then
      // never boots the room (observed 2026-11-06: zero sockets, empty body). Present a
      // normal Chrome UA built from the actual engine version instead.
      const major = String(browser.version?.() || '124').split('.')[0]
      const userAgent = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ` +
        `(KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
      const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false,
        viewport: { width: 1280, height: 900 }, locale: 'zh-CN', permissions: [], userAgent })
      if (!current()) { await context.close(); await browser.close(); return { status: 'stopped' } }
      this.context = context
      await context.route('**/*', async route => {
        const request = route.request()
        if (request.isNavigationRequest()) {
          if (!this.platform.sameRoom(request.url(), url)) return await route.abort('blockedbyclient')
        }
        if (!await this.checkRequest(request.url())) {
          try {
            const host = new URL(request.url()).hostname
            if (this.blockedHosts.size < 20 || this.blockedHosts.has(host)) {
              this.blockedHosts.set(host, (this.blockedHosts.get(host) || 0) + 1)
            }
          } catch {}
          return route.abort('blockedbyclient')
        }
        if (['media', 'font'].includes(request.resourceType())) return route.abort('blockedbyclient')
        return route.continue()
      })
      // Deliberately no context.routeWebSocket here. Routing the handshake through
      // connectToServer() stops Douyin's page from establishing its own push socket
      // (observed 2026-11-06: zero sockets on a live room, while the same page without
      // WS routing opened one immediately). page.on('websocket') observes frames
      // read-only without touching the connection, and the frame adapter still filters
      // every socket by platform host, push path and numeric room id before decoding.
      if (!current()) return { status: 'stopped' }
      const page = await context.newPage()
      if (!current()) { await page.close(); return { status: 'stopped' } }
      this.page = page
      context.on('page', popup => { if (popup !== page) popup.close().catch(() => {}) })
      browser.on('disconnected', () => { if (current()) this._disconnected('browser-disconnected') })
      page.on('close', () => { if (current()) this._disconnected('page-closed') })
      page.on('crash', () => { if (current()) this._disconnected('page-crashed') })
      await this._attachPage(page, { current, source })
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.navigationTimeoutMs })
      if (!current()) return { status: 'stopped' }
      if (!this.platform.sameRoom(page.url(), url)) throw new Error('NAVIGATION_BLOCKED')
      return await this._watchPage(page, { current, source })
    } catch (error) {
      if (!current()) return { status: 'stopped' }
      const code = ['PUBLIC_NETWORK_REQUIRED', 'NAVIGATION_BLOCKED', 'CHAT_SELECTOR_MISSING', 'PLAYWRIGHT_WEBSOCKET_ROUTING_REQUIRED'].includes(error.message)
        ? error.message : 'PUBLIC_CHAT_UNAVAILABLE'
      await this.stop({ silent: true })
      this._status('unavailable', code)
      return { status: 'unavailable', error: code }
    }
  }
  async _attachPage(page, { current, source }) {
    await page.exposeBinding('__livecastComment', async ({ frame }, raw) => {
      if (!current() || frame !== page.mainFrame()) return
      this.domReceived = (this.domReceived || 0) + 1
      await this.pipeline.ingest(source, raw)
    })
  }
  // The worker asks every adapter for diagnostics; the DOM adapter has no frames to
  // report, only how many comments it handed to the pipeline.
  getDiagnostics() {
    return { comments: this.domReceived || 0 }
  }
  async _watchPage(page, { current, source }) {
    await page.waitForSelector(this.selectors.list, { state: 'attached', timeout: this.selectorTimeoutMs })
    if (!current()) return { status: 'stopped' }
    const result = await page.evaluate(observeChatDom, { selectors: this.selectors,
      binding: '__livecastComment', pageSession: source.generation })
    if (!current()) return { status: 'stopped' }
    if (result.status !== 'watching') throw new Error('CHAT_SELECTOR_MISSING')
    this._status('watching', '公开网页 DOM 监听已就绪；尚不代表已收到新弹幕')
    this.healthTimer = setInterval(async () => {
      if (!current()) return
      try {
        const connected = await page.evaluate(() => window.__livecastDomCollector?.connected() === true)
        if (!connected) this._disconnected('chat-dom-disconnected')
      } catch { this._disconnected('page-unavailable') }
    }, 5000)
    this.healthTimer.unref?.()
    return { status: 'watching' }
  }
  _disconnected(reason) {
    if (this.stopped) return
    this._status('disconnected', reason)
    void this.stop({ silent: true })
  }
  async stop({ silent = false } = {}) {
    this.stopped = true
    this.operation++
    clearInterval(this.healthTimer)
    this.healthTimer = null
    if (this.source) this.pipeline.stopSource(this.source)
    this.source = null
    const context = this.context, browser = this.browser
    this.context = this.browser = this.page = null
    try { await context?.close() } catch {}
    try { await browser?.close() } catch {}
    if (!silent) this._status('stopped')
  }
}
