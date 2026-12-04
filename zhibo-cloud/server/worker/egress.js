import { lookup } from 'node:dns/promises'
import { createServer } from 'node:http'
import { connect, isIPv4 } from 'node:net'
import { allowedPlatformUrl, isPublicAddress } from '../runtime/live-platforms.js'

// CONNECT is the only permitted method. Use the checked IP for the TCP connection so
// Chromium, redirects and WebSockets cannot resolve a host again after the check.
export function deniedIPv4Addresses(value) {
  const addresses = (value || '').split(',').map(entry => entry.trim())
  if (addresses.length > 32 || addresses.some(address => !isIPv4(address))) {
    throw new Error('Set BARRAGE_DENY_IPS to the IPv4 addresses of this host and its public ingress')
  }
  return new Set(addresses)
}

export async function tunnelAddress(authority, resolve = lookup, denyIPs = new Set()) {
  const match = /^([a-z0-9.-]{1,253}):443$/i.exec(authority)
  if (!match || !allowedPlatformUrl('https://' + match[1])) return null
  const records = await resolve(match[1], { family: 4, all: true })
  if (!records.length || !records.every(({ family, address }) => family === 4 && isPublicAddress(address) && !denyIPs.has(address))) return null
  return records[0].address
}

export function createEgressServer({ denyIPs, resolve = lookup }) {
  const server = createServer({ maxHeaderSize: 4096, headersTimeout: 5000 }, (_, res) => res.writeHead(403).end())
  server.maxConnections = 192
  let tunnels = 0
  server.on('connect', async (req, client, head) => {
    client.on('error', () => client.destroy())
    if (tunnels >= 160) return client.destroy()
    tunnels++
    client.once('close', () => { tunnels-- })
    client.setTimeout(15000, () => client.destroy())
    client.pause()
    try {
      const address = await tunnelAddress(req.url, resolve, denyIPs)
      if (client.destroyed) return
      if (!address) return client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      const upstream = connect({ host: address, family: 4, port: 443 })
      client.once('close', () => upstream.destroy())
      upstream.on('error', () => client.destroy())
      upstream.once('close', () => client.destroy())
      upstream.once('connect', () => {
        client.setTimeout(120000)
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length) upstream.write(head)
        client.pipe(upstream).pipe(client)
      })
    } catch { client.destroy() }
  })
  return server
}
