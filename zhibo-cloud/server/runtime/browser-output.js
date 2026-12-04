import { randomUUID } from 'node:crypto'
import { fail } from '../validation.js'

export const browserId = roomId => 'browser:' + roomId
export const isBrowser = deviceId => deviceId?.startsWith('browser:')
const leaseMs = 15000

/** A polled command represents the desired current player state. The tab
 * retries the same command until acknowledged and owns its paused MP3 element. */
export function createBrowserOutput(onDisconnect) {
  const claims = new Map()
  function drop(claim) {
    if (claims.get(claim.deviceId) !== claim) return
    claims.delete(claim.deviceId)
    claim.wake?.()
    onDisconnect(claim)
  }
  function changed(claim) {
    claim.revision++
    claim.wake?.()
  }
  function setCommand(claim, command) {
    claim.command = command
    changed(claim)
  }
  function get(deviceId) {
    const claim = claims.get(deviceId)
    if (claim && claim.until <= Date.now()) { drop(claim); return null }
    return claim
  }
  const timer = setInterval(() => { for (const claim of claims.values()) get(claim.deviceId) }, 1000)
  timer.unref()
  return {
    get,
    claim(scope, owner) {
      const deviceId = browserId(scope.roomId)
      if (get(deviceId)) fail(409, '此直播间已有网页播放器，请先在原页面释放')
      const claimId = randomUUID()
      claims.set(deviceId, { ...scope, deviceId, claimId, owner, until: Date.now() + leaseMs, command: null, revision: 0 })
      return { claimId, leaseMs }
    },
    authenticate(scope, owner, claimId) {
      const claim = get(browserId(scope.roomId))
      if (!claim || claim.tenantId !== scope.tenantId || claim.owner !== owner || claim.claimId !== claimId) fail(409, '网页播放连接已结束，请重新连接')
      claim.until = Date.now() + leaseMs
      return claim
    },
    async poll(claim, afterRevision) {
      // A new player waits for a change to its last snapshot. Older players
      // omit the cursor and keep receiving the current command immediately.
      if (afterRevision === claim.revision && !claim.cancelPaused?.length) {
        if (claim.wake) fail(409, '播放器已有等待中的请求')
        await new Promise(resolve => {
          const timer = setTimeout(() => claim.wake(), 5000)
          claim.wake = () => { clearTimeout(timer); delete claim.wake; resolve() }
        })
      }
      if (get(claim.deviceId) !== claim) fail(409, '网页播放连接已结束，请重新连接')
      const cancelPausedStreamIds = claim.cancelPaused || []
      claim.cancelPaused = []
      return { command: claim.command, pendingInsertion: claim.pendingInsertion || null, cancelPausedStreamIds, revision: claim.revision }
    },
    setCommand,
    setInsertion(claim, insertion) {
      claim.pendingInsertion = insertion
      changed(claim)
    },
    cancelPaused(claim, streamId) {
      claim.cancelPaused = [...(claim.cancelPaused || []), streamId]
      changed(claim)
    },
    play(input, pauseStreamId) {
      const claim = get(input.deviceId)
      if (!claim || !input.isCurrent() || claim.tenantId !== input.tenantId || claim.claimId !== input.sessionId) throw new Error('BROWSER_SESSION_CHANGED')
      setCommand(claim, { ...input.message, ...(pauseStreamId ? { pause_stream_id: pauseStreamId } : {}) })
    },
    stop({ deviceId, message }) {
      const claim = get(deviceId)
      if (claim?.command?.stream_id === message.stream_id) {
        claim.pendingInsertion = null
        setCommand(claim, message)
      }
    },
    drop,
    logout(owner) { for (const claim of claims.values()) if (claim.owner === owner) drop(claim) },
    close() { clearInterval(timer); for (const claim of claims.values()) drop(claim) },
  }
}
