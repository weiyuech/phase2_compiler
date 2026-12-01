import { lstat, unlink } from 'node:fs/promises'
import { once } from 'node:events'

// Dedicated, single-writer Compose volume. Recover a stale socket after SIGKILL.
export async function listenUnix(server, path) {
  try {
    if (!(await lstat(path)).isSocket()) throw new Error('Unexpected IPC file')
    await unlink(path)
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  process.umask(0o077)
  server.listen(path)
  await once(server, 'listening')
}
