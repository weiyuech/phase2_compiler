import { createServer, connect } from 'node:net'
import { once } from 'node:events'
import { chromium } from 'playwright'
import { PublicDouyinFrameCollector } from '../runtime/public-douyin-frame-collector.js'
import { PublicWebCollector } from '../runtime/public-web-collector.js'
import { allowedPlatformUrl, platformForUrl } from '../runtime/live-platforms.js'
import { WORKER_SOCKET, EGRESS_SOCKET } from '../runtime/barrage-ipc.js'
import { createCollectorServer } from './collector.js'
import { listenUnix } from './listen.js'

// The worker has only loopback. Chromium's HTTP proxy is relayed to the independent
// CONNECT service over a second Unix socket, outside its network namespace.
const relay = createServer(client => {
  const proxy = connect(EGRESS_SOCKET)
  client.on('error', () => proxy.destroy())
  proxy.on('error', () => client.destroy())
  client.once('close', () => proxy.destroy())
  proxy.once('close', () => client.destroy())
  client.pipe(proxy).pipe(client)
})
relay.maxConnections = 160
relay.listen(0, '127.0.0.1')
await once(relay, 'listening')

const browserFactory = () => chromium.launch({
  headless: true, chromiumSandbox: true,
  // Use the worker's /dev/shm for Chromium shared memory. /tmp also holds its profile.
  ignoreDefaultArgs: ['--disable-dev-shm-usage'],
  proxy: { server: 'http://127.0.0.1:' + relay.address().port, bypass: '<-loopback>' },
  env: { PATH: process.env.PATH, HOME: '/tmp', TMPDIR: '/tmp', LANG: 'C.UTF-8' },
})
// Douyin exposes a push WebSocket we can decode; Kuaishou has none, so it uses the
// DOM observer. Both share the same browser, egress policy and pipeline.
const server = createCollectorServer({ token: process.env.BARRAGE_WORKER_TOKEN,
  collectorFactory: options => (platformForUrl(options.target) === 'douyin'
    ? new PublicDouyinFrameCollector({ ...options, browserFactory, checkRequest: allowedPlatformUrl })
    : new PublicWebCollector({ ...options, browserFactory, checkRequest: allowedPlatformUrl })) })
await listenUnix(server, WORKER_SOCKET)
