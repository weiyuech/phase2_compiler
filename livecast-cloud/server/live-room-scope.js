import { requirePlatformAdmin } from './admin.js'
import { requireSet } from './profiles.js'
import { id } from './validation.js'

export const liveRoomRoutes = ['/api/v1/rooms/:roomId', '/api/v1/admin/customers/:tenantId/sets/:roomId']

export async function liveRoomScope(app, request) {
  const admin = request.params.tenantId !== undefined
  const tenantId = admin ? id(request.params.tenantId).toLowerCase() : request.auth.tenantId
  const roomId = id(request.params.roomId).toLowerCase()
  await app.database.withTenant(tenantId, async tx => {
    if (admin) await requirePlatformAdmin(tx, request.auth.userId)
    await requireSet(tx, tenantId, roomId)
  })
  return { tenantId, roomId }
}

// Successful admin metadata edits trigger the same room-scoped post-commit
// hooks as customer edits, with the customer tenant taken from the checked route.
export function roomMutationRoute(request) {
  if (request.method === 'PATCH' && request.routeOptions.url === liveRoomRoutes[1]) {
    return { tenantId: request.params.tenantId.toLowerCase(), path: '/api/v1/rooms/' + request.params.roomId.toLowerCase() }
  }
  return { tenantId: request.auth.tenantId, path: request.url.split('?')[0] }
}
