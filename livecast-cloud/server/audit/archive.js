import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, opendir, link, unlink, readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, parse, resolve } from 'node:path'
import { AuditArchiveError, auditPolicy, validateArchiveRows, validateScope } from './policy.js'

const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_SCOPE_ENTRIES = 20002
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const owner = () => process.getuid?.()

// Refuse symlinks and writable ancestor directories. A root-owned sticky
// directory (e.g. /private/tmp) can contain our private 0700 directory.
async function privateDirectory(directory) {
  const root = parse(directory).root
  let current = root
  for (const component of directory.slice(root.length).split('/').filter(Boolean)) {
    current = join(current, component)
    let created = false
    try { await mkdir(current, { mode: 0o700 }); created = true } catch (error) { if (error.code !== 'EEXIST') throw error }
    const stat = await lstat(current)
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.uid !== 0 && stat.uid !== owner())) throw new Error()
    if (current === directory) {
      if (stat.uid !== owner() || (stat.mode & 0o777) !== 0o700) throw new Error()
    } else if ((stat.mode & 0o022) && !(stat.uid === 0 && (stat.mode & 0o1000))) throw new Error()
    if (created) { await syncDirectory(current); await syncDirectory(dirname(current)) }
  }
}
async function syncDirectory(directory) {
  const handle = await open(directory, constants.O_RDONLY | constants.O_NOFOLLOW)
  try { await handle.sync() } finally { await handle.close() }
}
async function readPrivateFile(path) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.uid !== owner() || (stat.mode & 0o777) !== 0o600 || stat.size > MAX_FILE_BYTES) throw new Error()
    return await handle.readFile()
  } finally { await handle.close() }
}

/** Optional local archive. Never creates or rotates CREDENTIALS_KEY. */
export async function createAuditArchive({ directory = process.env.AUDIT_ARCHIVE_DIR, encodedKey = process.env.CREDENTIALS_KEY,
  developmentDataDir, production = process.env.NODE_ENV === 'production' } = {}) {
  if (!directory) return null
  if (typeof directory !== 'string' || !isAbsolute(directory) || resolve(directory) !== directory || directory === parse(directory).root || directory.split('/').some(part => ['public', 'static', 'dist', 'node_modules'].includes(part))) throw new Error('AUDIT_ARCHIVE_DIR must be an absolute private directory outside public assets')
  if (owner() === undefined || !constants.O_NOFOLLOW) throw new Error('Audit archives require POSIX file ownership and no-follow support')
  let master
  if (encodedKey) master = Buffer.isBuffer(encodedKey) ? Buffer.from(encodedKey) : Buffer.from(encodedKey, 'base64')
  else if (!production && developmentDataDir) master = await readFile(join(developmentDataDir, 'credentials.key'))
  if (master?.length !== 32) throw new Error('Audit archives require the existing 32-byte CREDENTIALS_KEY')
  const key = Buffer.from(hkdfSync('sha256', master, 'miaofei', 'security-audit-archive-v1', 32))
  master.fill(0)
  await privateDirectory(directory)
  const aad = (tenantId, category) => Buffer.from(JSON.stringify(['livecast-security-audit-v1', tenantId, category]))
  async function scopeDirectory(tenantId, category) {
    validateScope(tenantId, category)
    if (tenantId !== tenantId.toLowerCase()) throw new TypeError('Audit tenant IDs must be canonical')
    await privateDirectory(directory)
    const path = join(directory, tenantId, category)
    await privateDirectory(path)
    return path
  }
  function decode(bytes, tenantId, category, archiveId) {
    if (bytes.length > MAX_FILE_BYTES) throw new Error()
    const envelope = JSON.parse(bytes.toString('utf8'))
    if (envelope.version !== 1 || typeof envelope.nonce !== 'string' || typeof envelope.tag !== 'string' || typeof envelope.data !== 'string') throw new Error()
    const nonce = Buffer.from(envelope.nonce, 'base64url'), tag = Buffer.from(envelope.tag, 'base64url')
    if (nonce.length !== 12 || tag.length !== 16) throw new Error()
    const cipher = createDecipheriv('aes-256-gcm', key, nonce)
    cipher.setAAD(aad(tenantId, category)); cipher.setAuthTag(tag)
    const plaintext = Buffer.concat([cipher.update(Buffer.from(envelope.data, 'base64url')), cipher.final()])
    if (digest(plaintext) !== archiveId) throw new Error()
    const payload = JSON.parse(plaintext.toString('utf8'))
    if (payload.version !== 1 || payload.tenantId !== tenantId || payload.category !== category) throw new Error()
    validateArchiveRows(payload.rows, tenantId, category)
    return payload.rows
  }
  function oldestRow(rows) {
    return rows.reduce((oldest, row) => {
      const order = `${row.created_at}/${row.id}`
      return oldest === null || order < oldest ? order : oldest
    }, null)
  }
  async function inventory(path, tenantId, category) {
    const archives = [], temporaryFiles = []
    const entries = await opendir(path)
    let count = 0
    for await (const entry of entries) {
      if (++count > MAX_SCOPE_ENTRIES) throw new Error()
      const filePath = join(path, entry.name), stat = await lstat(filePath)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== owner() || (stat.mode & 0o777) !== 0o600 || stat.size > MAX_FILE_BYTES) throw new Error()
      if (/^\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/.test(entry.name)) {
        temporaryFiles.push(filePath)
        continue
      }
      if (!/^[a-f0-9]{64}\.audit$/.test(entry.name)) throw new Error()
      const archiveId = entry.name.slice(0, -6)
      const rows = decode(await readPrivateFile(filePath), tenantId, category, archiveId)
      const ordered=[...rows].sort((a,b)=>a.created_at.localeCompare(b.created_at)||a.id.localeCompare(b.id))
      archives.push({ archiveId, filePath, bytes: stat.size, oldest: oldestRow(rows), count:rows.length,
        firstEventAt:ordered[0].created_at,lastEventAt:ordered.at(-1).created_at })
    }
    return { archives, temporaryFiles }
  }
  async function rotate(path, contents, archiveId, policy) {
    // Caller holds the tenant/category database maintenance lock. The current
    // batch is already durable and authenticated, so stale crash temporaries
    // and the oldest historical batches may now be discarded safely.
    let count = contents.archives.length
    let bytes = contents.archives.reduce((sum, entry) => sum + entry.bytes, 0)
    const candidates = contents.archives.filter(entry => entry.archiveId !== archiveId)
      .sort((a, b) => a.oldest < b.oldest ? -1 : a.oldest > b.oldest ? 1 : a.archiveId.localeCompare(b.archiveId))
    for (const filePath of contents.temporaryFiles) await unlink(filePath)
    let evictedFiles = 0
    for (const entry of candidates) {
      if (count <= policy.maxArchiveFiles && bytes <= policy.maxArchiveBytes) break
      await unlink(entry.filePath)
      count--; bytes -= entry.bytes; evictedFiles++
    }
    if (count > policy.maxArchiveFiles || bytes > policy.maxArchiveBytes) throw new Error()
    await syncDirectory(path)
    return evictedFiles
  }
  return {
    async write(tenantId, category, rows, limits) {
      let temporary
      try {
        validateArchiveRows(rows, tenantId, category)
        const policy = auditPolicy(limits)
        const path = await scopeDirectory(tenantId, category)
        const plaintext = Buffer.from(JSON.stringify({ version: 1, tenantId, category, rows }))
        const archiveId = digest(plaintext), destination = join(path, `${archiveId}.audit`)
        const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, nonce)
        cipher.setAAD(aad(tenantId, category))
        const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
        const bytes = Buffer.from(JSON.stringify({ version: 1, nonce: nonce.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'), data: encrypted.toString('base64url') }))
        // A single incoming batch must fit after rotation. Never destroy old
        // history to make room for a batch that cannot itself be retained.
        if (bytes.length > MAX_FILE_BYTES || bytes.length > policy.maxArchiveBytes) throw new Error()
        const contents = await inventory(path, tenantId, category)
        const previous = contents.archives.find(entry => entry.archiveId === archiveId)
        if (previous) {
          if (previous.bytes > policy.maxArchiveBytes) throw new Error()
          // A prior rollback/crash can leave a complete archive and unfinished
          // rotation. Reuse the authenticated batch and finish applying limits.
          await syncDirectory(path)
          const evictedFiles = await rotate(path, contents, archiveId, policy)
          decode(await readPrivateFile(destination), tenantId, category, archiveId)
          return { archiveId, count: rows.length, evictedFiles }
        }
        temporary = join(path, `.${randomUUID()}.tmp`)
        const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
        try { await handle.writeFile(bytes); await handle.sync() } finally { await handle.close() }
        decode(await readPrivateFile(temporary), tenantId, category, archiveId)
        // Atomic publication without overwriting an existing archive.
        try { await link(temporary, destination) } catch (error) { if (error.code !== 'EEXIST') throw error }
        decode(await readPrivateFile(destination), tenantId, category, archiveId)
        await syncDirectory(path)
        await unlink(temporary); temporary = null
        await syncDirectory(path)
        contents.archives.push({ archiveId, filePath: destination, bytes: bytes.length, oldest: oldestRow(rows) })
        const evictedFiles = await rotate(path, contents, archiveId, policy)
        decode(await readPrivateFile(destination), tenantId, category, archiveId)
        return { archiveId, count: rows.length, evictedFiles }
      } catch { throw new AuditArchiveError() }
      finally { if (temporary) await unlink(temporary).catch(() => {}) }
    },
    // Trusted storage primitive; user-facing callers must use store.readArchive.
    async read(tenantId, category, archiveId) {
      try {
        if (typeof archiveId !== 'string' || !/^[a-f0-9]{64}$/.test(archiveId)) throw new Error()
        const path = await scopeDirectory(tenantId, category)
        return decode(await readPrivateFile(join(path, `${archiveId}.audit`)), tenantId, category, archiveId)
      } catch { throw new AuditArchiveError() }
    },
    async list(tenantId,category) {
      try {
        const path=await scopeDirectory(tenantId,category),contents=await inventory(path,tenantId,category)
        return contents.archives.map(({archiveId,count,firstEventAt,lastEventAt,bytes})=>({archiveId,count,firstEventAt,lastEventAt,bytes}))
          .sort((a,b)=>a.firstEventAt.localeCompare(b.firstEventAt)||a.archiveId.localeCompare(b.archiveId))
      } catch { throw new AuditArchiveError() }
    },
    destroy() { key.fill(0) },
  }
}
