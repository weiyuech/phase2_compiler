import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDatabase } from '../server/db.js'
import { buildApp } from '../server/app.js'

test('static website serves built assets while keeping APIs authenticated and filesystem secrets inaccessible', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'livecast-static-'))
  const webRoot = join(directory, 'dist')
  let app, database
  try {
    await mkdir(webRoot)
    await writeFile(join(webRoot, 'index.html'), '<!doctype html><title>Public website</title>')
    await writeFile(join(webRoot, 'app.js'), 'window.publicWebsite=true;')
    const secret = 'PRIVATE_TEST_VALUE_MUST_NEVER_BE_SERVED'
    await writeFile(join(directory, 'private.txt'), secret)
    await writeFile(join(webRoot, '.env'), secret)
    database = await createDatabase(); await database.migrate()
    app = await buildApp({ database, origin: 'http://127.0.0.1:4173', webRoot })
    assert.equal((await app.inject('/')).statusCode, 200)
    const script = await app.inject('/app.js')
    assert.equal(script.statusCode, 200)
    assert.match(script.body, /publicWebsite/)
    assert.equal((await app.inject('/workspace')).statusCode, 200)
    assert.equal((await app.inject('/api/v1/bootstrap')).statusCode, 401)
    for (const path of ['/.env', '/.%65nv', '/../private.txt', '/%2e%2e/private.txt', '/%2e%2e%2fprivate.txt', '/..%5cprivate.txt', '/missing.js']) {
      const response = await app.inject(path)
      assert(!response.body.includes(secret), path)
      assert(response.statusCode >= 400, `${path}: ${response.statusCode}`)
    }
  } finally {
    await app?.close(); await database?.close()
    await rm(directory, { recursive: true, force: true })
  }
})
