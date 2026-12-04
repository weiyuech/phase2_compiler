import { deviceCode } from './robot-gateway.js'

const fullId = /^[0-9A-F]{12}$/
const maxBytes = 2 * 1024 * 1024

function parseSnapshot(data) {
  if (!Array.isArray(data.devices) || !data.bindings || typeof data.bindings !== 'object' || Array.isArray(data.bindings)) {
    throw new Error('Invalid vendor state')
  }
  const devices = new Map()
  function add(row, code, online) {
    const deviceId = typeof row?.device_id === 'string' && row.device_id.toUpperCase()
    if (!fullId.test(deviceId) || (code != null && (typeof code !== 'string' || code.toUpperCase() !== deviceCode(deviceId)))) {
      throw new Error('Invalid vendor identity')
    }
    // Only canonical IDs and presence leave this adapter.
    devices.set(deviceId, { deviceId, deviceCode: deviceCode(deviceId), online })
  }
  const reservedCodes = new Set()
  for (const [code, row] of Object.entries(data.bindings)) {
    // The factory can already own a short code without knowing its full ID.
    // Preserve this reservation for issuance even when it cannot be matched.
    if (/^LC-[0-9A-F]{4}-[0-9A-F]{4}$/i.test(code)) reservedCodes.add(code.toUpperCase())
    // Older console bindings can contain just the last eight digits. Never
    // invent the missing prefix or discard the other, identifiable boards.
    if (typeof row?.device_id !== 'string' || !fullId.test(row.device_id.toUpperCase())) continue
    add(row, code, false)
  }
  for (const row of data.devices) add(row, row?.device_code, true)
  return { status: 'available', devices, reservedCodes }
}

export function createVendorRobotSource(stateUrl, fetchImpl = fetch) {
  if (!stateUrl) return async () => ({ status: 'disabled', devices: new Map() })
  const url = new URL(stateUrl)
  if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/api/v1/state' ||
      url.username || url.password || url.search || url.hash) throw new Error('Invalid VENDOR_ROBOT_STATE_URL')
  let inFlight
  async function read() {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 3000)
    try {
      const response = await fetchImpl(url.href, { method: 'GET', headers: { accept: 'application/json' },
        redirect: 'error', signal: controller.signal })
      if (!response.ok || Number(response.headers.get('content-length')) > maxBytes) throw new Error('Vendor state unavailable')
      const chunks = []
      let size = 0
      for await (const chunk of response.body) {
        size += chunk.byteLength
        if (size > maxBytes) throw new Error('Vendor state too large')
        chunks.push(chunk)
      }
      return parseSnapshot(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    } catch {
      return { status: 'unavailable', devices: new Map() }
    } finally {
      clearTimeout(timeout)
      controller.abort()
    }
  }
  return () => (inFlight ||= read().finally(() => { inFlight = null }))
}
