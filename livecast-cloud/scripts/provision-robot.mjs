import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { normalizeRobotInventory } from '../server/runtime/robot-gateway.js'

// Offline operator command. It creates credentials but never connects a robot,
// writes its firmware, assigns an untrusted self-reported identity, or prints a token.
const options = {}
const args = process.argv.slice(2)
for (let index = 0; index < args.length; index += 2) {
  const key = args[index]
  if (!['--tenant', '--device', '--name', '--inventory', '--credential-output'].includes(key) || !args[index + 1] || options[key]) {
    throw new Error('Usage: node scripts/provision-robot.mjs --tenant TENANT_UUID --device FULL_12_HEX_ID --name NAME --inventory PRIVATE_JSON_PATH --credential-output NEW_PRIVATE_JSON_PATH')
  }
  options[key] = args[index + 1]
}
for (const key of ['--tenant', '--device', '--name', '--inventory', '--credential-output']) if (!options[key]) throw new Error(`Missing ${key}`)
const inventoryPath = resolve(options['--inventory']), credentialPath = resolve(options['--credential-output'])
if (inventoryPath === credentialPath) throw new Error('Inventory and credential output must be different files')
let existing = []
try {
  const info = await stat(inventoryPath)
  if (!info.isFile() || info.size > 1024 * 1024 || (info.mode & 0o077)) throw new Error('Existing inventory must be a private regular file (mode 0600)')
  existing = JSON.parse(await readFile(inventoryPath, 'utf8'))
} catch (error) { if (error.code !== 'ENOENT') throw error }
const token = randomBytes(32).toString('base64url')
const row = { tenantId: options['--tenant'].toLowerCase(), deviceId: options['--device'], name: options['--name'],
  tokenHash: createHash('sha256').update(token).digest('hex') }
normalizeRobotInventory([...existing, row])
await mkdir(dirname(credentialPath), { recursive: true, mode: 0o700 })
await mkdir(dirname(inventoryPath), { recursive: true, mode: 0o700 })
await writeFile(credentialPath, `${JSON.stringify({ deviceId: row.deviceId, token, protocolVersion: 1 }, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
const temporary = `${inventoryPath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
await writeFile(temporary, `${JSON.stringify([...existing, row], null, 2)}\n`, { flag: 'wx', mode: 0o600 })
await rename(temporary, inventoryPath)
console.log(`Provisioned inventory entry for ${row.deviceId}. Write the credential from the private output file to this device's NVS through the authorized provisioning process.`)
console.log('No network connection, firmware update, device binding or playback was performed. Restart the gateway after installing the inventory.')
