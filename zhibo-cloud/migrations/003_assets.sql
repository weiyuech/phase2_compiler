CREATE TABLE audio_assets (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  mime text NOT NULL CHECK (mime = 'audio/mpeg'),
  sample_rate integer NOT NULL CHECK (sample_rate = 16000),
  channels integer NOT NULL CHECK (channels = 1),
  duration_ms integer NOT NULL CHECK (duration_ms BETWEEN 1 AND 60000),
  bytes bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 5242880),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE INDEX audio_assets_tenant_idx ON audio_assets(tenant_id);
ALTER TABLE audio_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE audio_assets FORCE ROW LEVEL SECURITY;
CREATE POLICY audio_assets_tenant ON audio_assets FOR ALL TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
REVOKE ALL ON audio_assets FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON audio_assets TO livecast_app;
ALTER TABLE points ADD COLUMN audio_asset_id uuid;
ALTER TABLE points ADD CONSTRAINT points_audio_asset_tenant_fk
  FOREIGN KEY (tenant_id, audio_asset_id) REFERENCES audio_assets(tenant_id, id);
INSERT INTO schema_migrations(version) VALUES ('003_assets');
