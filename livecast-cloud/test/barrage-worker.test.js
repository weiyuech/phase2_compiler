import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { createCollectorServer } from '../server/worker/collector.js'
import { deniedIPv4Addresses, tunnelAddress } from '../server/worker/egress.js'
import { BarrageWorkerClient } from '../server/runtime/barrage-worker-client.js'
import { BarragePipeline } from '../server/runtime/barrage-pipeline.js'

test('worker egress forbids private/metadata targets and pins a checked public IPv4 address', async () => {
  let lookups = 0
  const resolve = async () => { lookups++; return [{ family: 4, address: '104.23.4.5' }] }
  for (const authority of ['169.254.169.254:443', 'database:5432', 'douyin.com.evil.test:443',
    'live.douyin.com:80', 'user@live.douyin.com:443', 'live.douyin.com/path:443']) {
    assert.equal(await tunnelAddress(authority, resolve), null)
  }
  assert.equal(lookups, 0)
  const denied = deniedIPv4Addresses('43.143.242.79, 8.8.8.8')
  assert.equal(await tunnelAddress('live.douyin.com:443', async () => [
    { family: 4, address: '104.23.4.5' }, { family: 4, address: '43.143.242.79' },
  ], denied), null)
  for (const invalid of ['', '43.143.242.79,foo', 'example.test']) assert.throws(() => deniedIPv4Addresses(invalid))
  assert.equal(await tunnelAddress('live.douyin.com:443', resolve), '104.23.4.5')
  assert.equal(await tunnelAddress('live.douyin.com:443', async () => [
    { family: 4, address: '104.23.4.5' }, { family: 4, address: '127.0.0.1' },
  ]), null)
})

test('one authenticated IPC connection owns one canonical room and relays bounded, locally scoped comments', { timeout: 6000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'barrage-'))
  const path = join(dir, 'worker.sock'), token = 'a'.repeat(64)
  let collectorScope, started, stopped
  const didStop = new Promise(resolve => { stopped = resolve })
  const server = createCollectorServer({ token, collectorFactory: ({ scope, pipeline, onStatus }) => ({
    async start(number) {
      collectorScope = scope
      started = number
      onStatus({ status: 'watching' })
      pipeline.ingest(scope, { eventId: '1', nickname: 'N', text: 'hello', occurredAt: Date.now(), honorLevel:21,fanLevel:0,
        tenantId: 'attacker', roomId: 'other', sessionId: 'other', audioUrl: 'https://evil.test' })
    },
    async stop() { stopped() },
    getDiagnostics() { return {} },
  }) })
  server.listen(path)
  await once(server, 'listening')
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true }) })

  const rejected = async (route, bearer, code) => {
    const ws = new WebSocket('ws+unix://' + path + ':' + route, { headers: { authorization: 'Bearer ' + bearer } })
    assert.match((await once(ws, 'error'))[0].message, new RegExp(String(code)))
  }
  await rejected('/collect/633588167925', 'wrong', 401)
  await rejected('/collect/https://live.douyin.com/633588167925', token, 400)
  assert.equal(started, undefined)

  const scope = { tenantId: 'customer', roomId: 'database-room', sessionId: 'unique-session' }
  let receive
  const received = new Promise(resolve => { receive = resolve })
  const pipeline = new BarragePipeline({ handle: async event => { receive(event) } })
  const client = new BarrageWorkerClient({ scope, pipeline, token, socketPath: path, onStatus() {} })
  t.after(() => client.stop())
  try {
    client.start('https://live.douyin.com/633588167925')
    const event = await received
    assert.deepEqual([event.tenantId, event.roomId, event.sessionId], Object.values(scope))
    assert.equal(event.text, 'hello')
    assert.deepEqual([event.honorLevel,event.fanLevel],[21,0])
    // The worker receives the canonical URL, never a bare platform id.
    assert.equal(started, 'https://live.douyin.com/633588167925')
    assert.match(collectorScope.roomId, /^[0-9a-f]{16}$/)
    assert.notEqual(collectorScope.tenantId, scope.tenantId)
    await rejected('/collect/' + Buffer.from('https://live.douyin.com/888888').toString('base64url'), token, 503)
  } finally { client.stop() }
  await didStop
  assert.equal(pipeline.sources.size, 0)
})
