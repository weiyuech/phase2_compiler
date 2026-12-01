export const WORKER_SOCKET = '/run/barrage-worker/collector.sock'
export const EGRESS_SOCKET = '/run/barrage-egress/proxy.sock'
export const MAX_EVENT_BYTES = 16 * 1024
export const MAX_EVENTS_PER_SECOND = 128

export function workerToken(value) {
  if (!/^[a-zA-Z0-9_-]{32,128}$/.test(value || '')) throw new Error('Set a dedicated random BARRAGE_WORKER_TOKEN of at least 32 characters')
  return value
}

const counters = ['sockets', 'frames', 'decodedFrames', 'comments', 'ignoredFrames', 'droppedFrames',
  'unsupportedMessages', 'rejectedComments', 'ingestErrors']

export function workerDiagnostics(diagnostics) {
  return Object.fromEntries(counters.filter(key => Number.isSafeInteger(diagnostics[key]) && diagnostics[key] >= 0)
    .map(key => [key, diagnostics[key]]))
}
