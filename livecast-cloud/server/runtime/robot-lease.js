import pg from 'pg'

/** A dedicated session advisory lock prevents two serving processes from owning
 * this database's devices. The connection must never return to a query pool. */
export async function acquireRobotLease(databaseUrl, onLost) {
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5000,
    keepAlive: true, keepAliveInitialDelayMillis: 10000, query_timeout: 5000 })
  let intentional = false, lost = false
  const failClosed = () => {
    if (intentional || lost) return
    lost = true
    Promise.resolve(onLost()).catch(() => {})
  }
  client.on('error', failClosed)
  client.on('end', failClosed)
  try {
    await client.connect()
    const { rows } = await client.query("SELECT pg_try_advisory_lock(1701745257, 1818850156) AS acquired")
    if (!rows[0]?.acquired) throw new Error('Another process already owns the robot gateway')
  } catch (error) { intentional = true; await client.end().catch(() => {}); throw error }
  // Keep failure detection bounded even behind a proxy with a half-open TCP link.
  let checking = false
  const timer = setInterval(async () => {
    if (checking || intentional || lost) return
    checking = true
    try { await client.query({ text: 'SELECT 1', query_timeout: 5000 }) } catch { failClosed() }
    finally { checking = false }
  }, 10000)
  timer.unref()
  return {
    async assertOwned() {
      if (lost || intentional) throw new Error('ROBOT_GATEWAY_OWNERSHIP_LOST')
      try {
        const { rows } = await client.query(`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory'
          AND pid=pg_backend_pid() AND classid=1701745257::oid AND objid=1818850156::oid AND granted) AS owned`)
        if (!rows[0]?.owned) throw new Error('ROBOT_GATEWAY_OWNERSHIP_LOST')
      } catch (error) { failClosed(); throw error }
    },
    close: async () => { intentional = true; clearInterval(timer); await client.end().catch(() => {}) } }
}
