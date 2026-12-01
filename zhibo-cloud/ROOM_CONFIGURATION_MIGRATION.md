# Canonical room configuration migration

Before deploying, stop old application writers and take a complete database backup together with a secure backup of the existing credential key. Applying SQL migration `009_unified_room_configuration` only creates migration bookkeeping. The application must then await `unifyRoomConfigurations({ database, vault, managedServices })` from `server/unify-room-configurations.js` before accepting traffic or starting runtime workers. This module does not wire itself into startup.

Every room has three canonical rows in `room_speech_profiles`: `cruise` (shared by point and stationary speech), `transit`, and `barrage`. Existing `room_service_selection.source` determines which historical configuration survives. BYOK selections preserve existing rows and ciphertext. Managed selections copy database profiles and re-encrypt credentials using the canonical room/kind scope. Only an absent managed database row may import the matching entry from the injected legacy manager. Without either entry, the canonical group becomes unconfigured; an inactive BYOK draft is never activated. Missing selections retain the former runtime default of managed.

`account_service_access.byok_enabled` is unchanged and is never used to choose migration data. The new runtime must treat this field solely as permission to view/edit the canonical configuration.

Each tenant is an independent transaction, serialized using its tenant row. An immutable completion marker skips successful tenants on restart. Any failure rolls back that tenant and rejects startup; completed tenants remain committed. Diagnostics contain identifiers and a migration stage only. Credential plaintext is never written to SQL, logged, or returned.

Original overwritten canonical rows, including their ciphertext, are archived in the append-only, tenant-isolated `room_configuration_originals` table. Managed profiles, old selection rows, and audit history remain untouched. Do not automatically delete marker/history rows to rerun migration: completed tenants may already contain newer edits. A rollback requires an operator-controlled database restore or a deliberate restoration from the archived ciphertext, using the original credential key. The archive supplements the pre-deployment backup; it does not replace it.

Keep old writers stopped throughout rollout, and ensure newly created rooms are initialized by the new application: the completion marker intentionally prevents replaying obsolete selections for a migrated tenant.
