// Counts only an anonymous local browser session. No account, storage, robot or speech.
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { get } from 'node:https'
import { lookup } from 'node:dns/promises'
import { networkInterfaces } from 'node:os'
import { chromium } from 'playwright'
import { PublicDouyinFrameCollector } from '../server/runtime/public-douyin-frame-collector.js'
import { allowedPlatformUrl, normalizeLiveUrl } from '../server/runtime/live-platforms.js'
import { workerDiagnostics } from '../server/runtime/barrage-ipc.js'
import { createEgressServer, deniedIPv4Addresses, tunnelAddress } from '../server/worker/egress.js'

// Fixed public DNS service; send only an allowlisted hostname, never URLs. Connect
// by IP and verify the service certificate even on a network using synthetic DNS.
function aliDns(hostname) {
  return new Promise((resolve, reject) => {
    const req = get('https://223.5.5.5/resolve?type=A&name=' + encodeURIComponent(hostname), {
      rejectUnauthorized: true, agent: false, signal: AbortSignal.timeout(5000),
    }, res => {
      const chunks = []
      let bytes = 0
      res.on('error', reject)
      res.on('data', chunk => {
        bytes += chunk.length
        if (bytes > 32768) req.destroy(new Error('DNS_RESPONSE_LIMIT'))
        else chunks.push(chunk)
      })
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) throw new Error()
          const reply = JSON.parse(Buffer.concat(chunks))
          if (reply.Status !== 0 || reply.TC || !Array.isArray(reply.Answer)) throw new Error()
          resolve(reply.Answer.filter(record => record.type === 1).map(record => ({ family: 4, address: record.data })))
        } catch { reject(new Error('DNS_RESPONSE_UNAVAILABLE')) }
      })
    })
    req.on('error', reject)
  })
}

async function run() {
  const room = normalizeLiveUrl(process.argv[2])
  const seconds = Number(process.argv[3] || 120)
  const dns = process.env.BARRAGE_SMOKE_DNS || 'alidns'
  if (!Number.isInteger(seconds) || seconds < 5 || seconds > 600 || !['alidns', 'system'].includes(dns))
    throw new Error('INVALID_SMOKE_OPTIONS')
  let channel = 'chromium'
  if (!existsSync(chromium.executablePath())) {
    if (process.platform !== 'darwin' || !existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'))
      throw new Error('BROWSER_NOT_INSTALLED')
    channel = 'chrome'
  }
  const resolve = dns === 'alidns' ? aliDns : lookup
  const denyIPs = process.env.BARRAGE_DENY_IPS ? deniedIPv4Addresses(process.env.BARRAGE_DENY_IPS) : new Set()
  for (const iface of Object.values(networkInterfaces()).flat()) if (iface?.family === 'IPv4') denyIPs.add(iface.address)
  const address = await tunnelAddress('live.douyin.com:443', resolve, denyIPs).catch(() => null)
  if (!address) throw new Error('PUBLIC_DNS_UNAVAILABLE')

  const proxy = createEgressServer({ resolve, denyIPs })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  let stage = 'launching-browser'
  let status = 'connecting', reason, delivered = 0, withHonor = 0, withFan = 0
  let finish
  const done = new Promise(resolve => { finish = resolve })
  const interrupted = () => { reason = 'interrupted'; finish() }
  process.once('SIGINT', interrupted)
  process.once('SIGTERM', interrupted)
  const collector = new PublicDouyinFrameCollector({
    scope: { tenantId: 'smoke', roomId: new URL(room).pathname.slice(1), sessionId: 'local' },
    // The CONNECT proxy checks all answers and pins the address for HTTP and WS.
    checkRequest: allowedPlatformUrl,
    browserFactory: async () => {
      const browser = await chromium.launch({
        channel, headless: true, chromiumSandbox: true,
        proxy: { server: 'http://127.0.0.1:' + proxy.address().port, bypass: '<-loopback>' },
        args: ['--mute-audio', '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
      })
      stage = 'opening-room'
      return browser
    },
    pipeline: { startSource: scope => scope, stopSource() {}, ingest(_, comment) {
      delivered++
      if (Number.isInteger(comment.honorLevel)) withHonor++
      if (Number.isInteger(comment.fanLevel)) withFan++
    } },
    onStatus: event => {
      status = event.status
      if (status === 'watching') stage = 'watching'
      if (['disconnected', 'unavailable'].includes(status)) {
        reason = /^[A-Za-z][\w-]{0,79}$/.test(event.detail) ? event.detail : 'collector-unavailable'
        finish()
      }
    },
  })
  const timer = setTimeout(finish, seconds * 1000)
  const starting = collector.start(room)
  try {
    await Promise.race([done, starting.then(() => done)])
    const diagnostics = workerDiagnostics(collector.getDiagnostics())
    const ok = delivered > 0 && !reason
    console.log(JSON.stringify({ ok, dns, channel, stage, status, reason, ...diagnostics, delivered, withHonor, withFan }))
    if (!ok) process.exitCode = 1
  } finally {
    clearTimeout(timer)
    await collector.stop({ silent: true })
    await starting
    proxy.close()
    process.off('SIGINT', interrupted)
    process.off('SIGTERM', interrupted)
  }
}

run().catch(error => {
  const reason = ['INVALID_DOUYIN_URL', 'INVALID_SMOKE_OPTIONS', 'BROWSER_NOT_INSTALLED', 'PUBLIC_DNS_UNAVAILABLE'].includes(error.message)
    ? error.message : 'LOCAL_SMOKE_FAILED'
  console.error(JSON.stringify({ ok: false, reason }))
  process.exitCode = 1
})
