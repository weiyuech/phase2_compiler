import { createEgressServer, deniedIPv4Addresses } from './egress.js'
import { listenUnix } from './listen.js'
import { EGRESS_SOCKET } from '../runtime/barrage-ipc.js'

const denyIPs = deniedIPv4Addresses(process.env.BARRAGE_DENY_IPS)
await listenUnix(createEgressServer({ denyIPs }), EGRESS_SOCKET)
