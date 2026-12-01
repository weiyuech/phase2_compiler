import { managedSecretScope, setSecretScope } from './secrets.js'

// Point and stationary speech share cruise; do not create a fourth profile kind.
const kinds = ['cruise', 'transit', 'barrage']
const emptyProfile = {
  provider: 'doubao', model: '', voice: '', fallback_provider: 'deepseek',
  fallback_model: '', deepseek_platform: 'official', prompt_mode: 'default',
  custom_prompt: '', style_requirement: '', connection_options: {},
}

function nextRevision(original, selected) {
  const value = Math.max(Number(original?.revision ?? 0), Number(selected?.revision ?? 0))
  if (!Number.isSafeInteger(value) || value < 0 || value >= Number.MAX_SAFE_INTEGER) {
    throw new Error('Configuration revision cannot be advanced')
  }
  return value + 1
}

async function replaceCanonical(tx, tenantId, roomId, kind, profile, envelope, original) {
  const value = { ...emptyProfile, ...profile }
  const revision = nextRevision(original, profile)
  // Archive the stored row, not an object containing decrypted credentials.
  await tx.query(`INSERT INTO room_configuration_originals(tenant_id,room_id,kind,profile_snapshot)
    SELECT tenant_id,room_id,kind,to_jsonb(p) FROM room_speech_profiles p
    WHERE tenant_id=$1 AND room_id=$2 AND kind=$3
    ON CONFLICT(tenant_id,room_id,kind) DO NOTHING`, [tenantId, roomId, kind])
  await tx.query(`INSERT INTO room_speech_profiles(
      tenant_id,room_id,kind,provider,model,voice,fallback_provider,fallback_model,
      deepseek_platform,prompt_mode,custom_prompt,style_requirement,
      connection_options,credentials_encrypted,revision)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
    ON CONFLICT(tenant_id,room_id,kind) DO UPDATE SET
      provider=EXCLUDED.provider,model=EXCLUDED.model,voice=EXCLUDED.voice,
      fallback_provider=EXCLUDED.fallback_provider,fallback_model=EXCLUDED.fallback_model,
      deepseek_platform=EXCLUDED.deepseek_platform,prompt_mode=EXCLUDED.prompt_mode,
      custom_prompt=EXCLUDED.custom_prompt,style_requirement=EXCLUDED.style_requirement,
      connection_options=EXCLUDED.connection_options,credentials_encrypted=EXCLUDED.credentials_encrypted,
      revision=EXCLUDED.revision,updated_at=now()`,
  [tenantId, roomId, kind, value.provider, value.model, value.voice,
    value.fallback_provider, value.fallback_model, value.deepseek_platform,
    value.prompt_mode, value.custom_prompt, value.style_requirement,
    JSON.stringify(value.connection_options), envelope, revision])
}

/**
 * Await after SQL migrations and before registering/starting serving processes.
 * Run during a maintenance window with old application writers stopped. Take a
 * full pre-deployment DB backup: canonical BYOK drafts can be replaced when the
 * active source was managed. Original rows are additionally archived in SQL.
 *
 * Each tenant commits independently. A failure rejects this promise so startup
 * must stop; restarting safely skips already completed tenants. Neither access
 * grants nor legacy source/managed/history rows are changed by this operation.
 * managedServices is the optional legacy manager exposing get(tenant,room,kind).
 */
export async function unifyRoomConfigurations({ database, vault, managedServices } = {}) {
  if (typeof database?.query !== 'function' || typeof database?.withTenant !== 'function') {
    throw new TypeError('Room configuration migration requires a tenant database')
  }
  if (typeof vault?.open !== 'function' || typeof vault?.seal !== 'function') {
    throw new TypeError('Room configuration migration requires the existing credential vault')
  }
  if (managedServices != null && typeof managedServices.get !== 'function') {
    throw new TypeError('Legacy managed services must expose get')
  }

  const tenants = (await database.query('SELECT id FROM tenants ORDER BY id')).rows
  const result = { migratedTenants: 0, skippedTenants: 0, migratedRooms: 0 }
  for (const { id: tenantId } of tenants) {
    let roomId = null, kind = null, stage = 'tenant'
    try {
      const migration = await database.withTenant(tenantId, async tx => {
        // Lock an existing row before testing the marker so concurrent startup
        // processes cannot both overwrite a tenant's canonical configurations.
        const tenant = await tx.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [tenantId])
        if (!tenant.rows.length) throw new Error('Tenant disappeared during migration')
        const done = await tx.query('SELECT tenant_id FROM room_configuration_migrations WHERE tenant_id=$1', [tenantId])
        if (done.rows.length) return null
        const rooms = (await tx.query('SELECT id FROM rooms WHERE tenant_id=$1 ORDER BY id FOR UPDATE', [tenantId])).rows
        for (const room of rooms) {
          roomId = room.id
          kind = null
          stage = 'selection'
          const selection = (await tx.query('SELECT source FROM room_service_selection WHERE tenant_id=$1 AND room_id=$2 FOR UPDATE', [tenantId, roomId])).rows[0]
          // Old runtime used managed for rooms created without a selection row.
          // Account permission is intentionally not consulted: it is not a source.
          const source = selection?.source ?? 'managed'
          if (source !== 'managed' && source !== 'byok') throw new Error('Unknown historical source')
          for (kind of kinds) {
            stage = 'profile'
            if (source === 'byok') {
              // Existing active BYOK ciphertext and all profile values stay exact.
              await tx.query(`INSERT INTO room_speech_profiles(tenant_id,room_id,kind)
                VALUES($1,$2,$3) ON CONFLICT(tenant_id,room_id,kind) DO NOTHING`, [tenantId, roomId, kind])
              continue
            }
            const original = (await tx.query('SELECT * FROM room_speech_profiles WHERE tenant_id=$1 AND room_id=$2 AND kind=$3 FOR UPDATE', [tenantId, roomId, kind])).rows[0]
            const managed = (await tx.query('SELECT * FROM managed_room_profiles WHERE tenant_id=$1 AND room_id=$2 AND kind=$3 FOR UPDATE', [tenantId, roomId, kind])).rows[0]
            let profile = emptyProfile, envelope = null
            if (managed) {
              profile = managed
              // Even an incomplete DB draft superseded the legacy file. Never
              // substitute another source because a model or credential is empty.
              if (managed.credentials_encrypted != null) {
                stage = 'credential_rewrap'
                envelope = vault.seal(
                  vault.open(managed.credentials_encrypted, tenantId, managedSecretScope(roomId, kind)),
                  tenantId, setSecretScope(roomId, kind))
              }
            } else if (managedServices) {
              stage = 'legacy_import'
              const legacy = await managedServices.get(tenantId, roomId, kind)
              if (legacy) {
                if (!legacy.profile || !legacy.secrets || typeof legacy.secrets !== 'object' || Array.isArray(legacy.secrets)) {
                  throw new Error('Invalid legacy service entry')
                }
                profile = legacy.profile
                envelope = Object.keys(legacy.secrets).length
                  ? vault.seal(legacy.secrets, tenantId, setSecretScope(roomId, kind)) : null
              }
            }
            // No selected managed profile means unconfigured, never an inactive
            // BYOK draft. Its prior ciphertext is retained in the originals table.
            stage = 'canonical_write'
            await replaceCanonical(tx, tenantId, roomId, kind, profile, envelope, original)
          }
        }
        roomId = null; kind = null; stage = 'completion'
        await tx.query('INSERT INTO room_configuration_migrations(tenant_id,room_count) VALUES($1,$2)', [tenantId, rooms.length])
        return rooms.length
      })
      if (migration === null) result.skippedTenants++
      else { result.migratedTenants++; result.migratedRooms += migration }
    } catch {
      // Do not forward driver, manager or vault error payloads: they may contain
      // configuration or credentials. This context is sufficient to locate data.
      const error = new Error(`Room configuration migration failed for tenant ${tenantId}; stage=${stage}${roomId ? `; room=${roomId}` : ''}${kind ? `; kind=${kind}` : ''}. Startup must stop.`)
      error.code = 'ROOM_CONFIGURATION_MIGRATION_FAILED'
      error.tenantId = tenantId
      error.roomId = roomId
      error.kind = kind
      error.stage = stage
      throw error
    }
  }
  return result
}
