import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { WebSocket } from 'ws'
import { deviceCode } from '../server/runtime/robot-gateway.js'

const usage = 'Usage: node scripts/robot-wss-smoke.mjs --url wss://HOST/ws/livecast --device FULL_12_HEX_ID --credential PRIVATE_JSON_FILE'
const notice = 'Use an offline or dedicated test device: this login replaces any existing session for its device ID.'
class SmokeError extends Error {}

function parseArgs(args) {
  const options = new Map()
  for (let i = 0; i < args.length; i += 2) {
    if (!['--url', '--device', '--credential'].includes(args[i]) || !args[i + 1] || options.has(args[i])) throw new SmokeError(usage)
    options.set(args[i], args[i + 1])
  }
  if (options.size !== 3) throw new SmokeError(usage)
  const deviceId = options.get('--device').toUpperCase()
  if (!/^[0-9A-F]{12}$/.test(deviceId)) throw new SmokeError('A full 12-hex device ID is required.')
  let url
  try { url = new URL(options.get('--url')) } catch { throw new SmokeError('Invalid endpoint URL.') }
  if (url.protocol !== 'wss:' || url.username || url.password || url.pathname !== '/ws/livecast' || /[?#]/.test(url.href)) {
    throw new SmokeError('Use a wss://HOST/ws/livecast URL without user info, query or fragment.')
  }
  return { url, deviceId, path: options.get('--credential') }
}

async function readToken(path, deviceId) {
  let file, credential
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await file.stat()
    if (!info.isFile() || info.size > 16384 || (info.mode & 0o077)) throw new Error()
    credential = JSON.parse(await file.readFile('utf8'))
  } catch {
    throw new SmokeError('Cannot read credential: use a private regular JSON file (mode 0600).')
  } finally { await file?.close() }
  if (typeof credential?.token !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(credential.token)
    || (credential.deviceId !== undefined && credential.deviceId !== deviceId)
    || (credential.protocolVersion !== undefined && credential.protocolVersion !== 1)) {
    throw new SmokeError('Invalid credential or device ID/protocol mismatch.')
  }
  return credential.token
}

function probe(url, deviceId, token) {
  return new Promise((resolve, reject) => {
    const clientId = randomUUID(), code = deviceCode(deviceId)
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}`, 'Device-Id': deviceId,
      'Device-Code': code, 'Protocol-Version': '1', 'Client-Id': clientId },
      rejectUnauthorized: true, followRedirects: false, perMessageDeflate: false, maxPayload: 1024 * 1024, closeTimeout: 1000 })
    let ack, done = false
    function fail(message) {
      if (done) return
      done = true
      clearTimeout(timer)
      ws.terminate()
      reject(new SmokeError(message))
    }
    const timer = setTimeout(() => fail('Timed out waiting for handshake and sync.'), 10000)
    ws.once('unexpected-response', (_request, response) => fail(`Handshake rejected: HTTP ${response.statusCode}.`))
    ws.on('error', () => fail('WSS connection failed; check the address, TLS trust and network.'))
    ws.on('close', code => fail(`Connection closed before sync (code ${code}).`))
    ws.once('open', () => ws.send(JSON.stringify({ type: 'hello', version: 1, device_id: deviceId,
      device_code: code, client_id: clientId })))
    ws.on('message', (raw, binary) => {
      if (done) return
      let message
      try { if (binary) throw new Error(); message = JSON.parse(raw.toString()) }
      catch { return fail('Expected a text JSON frame.') }
      if (message?.type === 'ping') return // The short probe never sends application commands beyond hello.
      if (!ack) {
        if (message?.type !== 'hello_ack' || typeof message.bound !== 'boolean'
          || (message.bound ? typeof message.room_id !== 'string' || !message.room_id : message.room_id !== null)) {
          return fail('Expected a valid hello_ack before points_sync.')
        }
        ack = message
        return
      }
      if (message?.type !== 'points_sync' || message.room_id !== ack.room_id || !Array.isArray(message.points)
        || !Number.isSafeInteger(message.seq) || (ack.bound ? message.seq < 1 : message.seq !== 0 || message.points.length !== 0)) {
        return fail('Expected points_sync matching hello_ack.')
      }
      done = true
      clearTimeout(timer)
      ws.close(1000)
      resolve(`PASS: hello_ack then points_sync; bound=${ack.bound}, points=${message.points.length}.`)
    })
  })
}

try {
  if (process.argv.slice(2).join(' ') === '--help') console.log(`${usage}\n${notice}`)
  else {
    const { url, deviceId, path } = parseArgs(process.argv.slice(2))
    const token = await readToken(path, deviceId)
    console.error(notice)
    console.log(await probe(url, deviceId, token))
  }
} catch (error) {
  // Never echo credential contents, HTTP bodies, close reasons or server frames.
  console.error(error instanceof SmokeError ? error.message : 'Robot WSS smoke test failed.')
  process.exitCode = 1
}
