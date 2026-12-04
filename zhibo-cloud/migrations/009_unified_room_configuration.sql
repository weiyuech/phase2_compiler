-- Take a complete database backup before deployment: an active managed profile
-- replaces the canonical room_speech_profiles row, including an inactive BYOK
-- draft. The application migration rewraps ciphertext with the canonical AAD.
-- Keep all old managed profiles, selection rows and audit history for rollback.
CREATE TABLE room_configuration_migrations (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  completed_at timestamptz NOT NULL DEFAULT now(),
  room_count integer NOT NULL CHECK (room_count >= 0)
);

-- Preserve overwritten drafts exactly as stored, including encrypted credentials.
-- No room FK: deleting a room must not silently delete migration history.
CREATE TABLE room_configuration_originals (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  room_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('cruise', 'transit', 'barrage')),
  profile_snapshot jsonb NOT NULL CHECK (jsonb_typeof(profile_snapshot) = 'object'),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, room_id, kind)
);

ALTER TABLE room_configuration_migrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE room_configuration_migrations FORCE ROW LEVEL SECURITY;
ALTER TABLE room_configuration_originals ENABLE ROW LEVEL SECURITY;
ALTER TABLE room_configuration_originals FORCE ROW LEVEL SECURITY;
CREATE POLICY room_configuration_migrations_read ON room_configuration_migrations FOR SELECT TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY room_configuration_migrations_append ON room_configuration_migrations FOR INSERT TO livecast_app
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY room_configuration_originals_read ON room_configuration_originals FOR SELECT TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY room_configuration_originals_append ON room_configuration_originals FOR INSERT TO livecast_app
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
REVOKE ALL ON room_configuration_migrations, room_configuration_originals FROM PUBLIC, livecast_app;
GRANT SELECT, INSERT ON room_configuration_migrations, room_configuration_originals TO livecast_app;
INSERT INTO schema_migrations(version) VALUES ('009_unified_room_configuration');
