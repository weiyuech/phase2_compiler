import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { WebSocketServer } from 'ws'

const exec = promisify(execFile)
const script = fileURLToPath(new URL('../scripts/robot-wss-smoke.mjs', import.meta.url))

test('WSS smoke exchanges only hello, checks ordered sync and suppresses peer-supplied secrets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'robot-smoke-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const key = join(dir, 'key.pem'), cert = join(dir, 'cert.pem'), credential = join(dir, 'credential.json')
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert])
  const token = randomBytes(32).toString('base64url'), id = 'AABBCCDDEEFF'
  await writeFile(credential, JSON.stringify({ token, deviceId: id, protocolVersion: 1 }), { mode: 0o600 })
  const server = createServer({ key: await readFile(key), cert: await readFile(cert) })
  const wss = new WebSocketServer({ server, path: '/ws/livecast' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => { wss.close(); await new Promise(resolve => server.close(resolve)) })
  const url = `wss://127.0.0.1:${server.address().port}/ws/livecast`
  const run = () => exec(process.execPath, [script, '--url', url, '--device', id, '--credential', credential],
    { env: { ...process.env, NODE_EXTRA_CA_CERTS: cert }, timeout: 15000 })
  let reverse = false
  const sent = []
  wss.on('connection', (socket, req) => {
    assert.ok(req.headers.authorization === `Bearer ${token}`)
    assert.equal(req.headers['device-id'], id)
    assert.equal(req.headers['device-code'], 'LC-CCDD-EEFF')
    assert.equal(req.headers['protocol-version'], '1')
    assert.match(req.headers['client-id'], /^[a-f0-9-]{36}$/)
    socket.on('message', raw => {
      const msg = JSON.parse(raw)
      sent.push(msg.type)
      assert.deepEqual(msg, { type: 'hello', version: 1, device_id: id,
        device_code: 'LC-CCDD-EEFF', client_id: req.headers['client-id'] })
      const frames = [{ type: 'hello_ack', bound: false, room_id: null },
        { type: 'points_sync', room_id: null, seq: 0, points: [], peer_data: token }]
      for (const frame of reverse ? frames.reverse() : frames) socket.send(JSON.stringify(frame))
    })
  })
  const ok = await run()
  assert.match(ok.stdout, /PASS.*hello_ack then points_sync; bound=false, points=0/)
  assert.ok(!(ok.stderr + ok.stdout).includes(token))
  reverse = true
  await assert.rejects(run(), error => error.code === 1 && /Expected a valid hello_ack/.test(error.stderr)
    && !(error.stdout + error.stderr).includes(token))
  assert.deepEqual(sent, ['hello', 'hello'])
})
