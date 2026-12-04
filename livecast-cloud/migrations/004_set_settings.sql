-- A room is the durable set boundary. Device/Douyin pairing remains separate.
-- Migrate non-secret preferences only; never fan legacy credentials out to sets.
CREATE TABLE room_speech_profiles (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  room_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('cruise', 'transit', 'barrage')),
  provider text NOT NULL DEFAULT 'doubao' CHECK (provider IN ('doubao', 'deepseek', 'qwen')),
  model text NOT NULL DEFAULT '' CHECK (length(model) <= 120),
  voice text NOT NULL DEFAULT '' CHECK (length(voice) <= 120),
  fallback_provider text NOT NULL DEFAULT 'deepseek' CHECK (fallback_provider IN ('none', 'doubao', 'deepseek', 'qwen')),
  fallback_model text NOT NULL DEFAULT '' CHECK (length(fallback_model) <= 120),
  deepseek_platform text NOT NULL DEFAULT 'official' CHECK (deepseek_platform IN ('official', 'ark')),
  prompt_mode text NOT NULL DEFAULT 'default' CHECK (prompt_mode IN ('default', 'custom')),
  custom_prompt text NOT NULL DEFAULT '' CHECK (length(custom_prompt) <= 32000),
  style_requirement text NOT NULL DEFAULT '' CHECK (length(style_requirement) <= 1000),
  credentials_encrypted text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, room_id, kind),
  FOREIGN KEY (tenant_id, room_id) REFERENCES rooms(tenant_id, id) ON DELETE CASCADE
);
CREATE TABLE room_service_access (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  room_id uuid NOT NULL,
  byok_enabled boolean NOT NULL DEFAULT false,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, room_id),
  FOREIGN KEY (tenant_id, room_id) REFERENCES rooms(tenant_id, id) ON DELETE CASCADE
);
CREATE TABLE platform_admins (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE platform_admin_audit (
  id uuid PRIMARY KEY,
  actor text NOT NULL CHECK (length(actor) BETWEEN 1 AND 200),
  target_user_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('grant', 'revoke')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE service_access_audit (
  id uuid PRIMARY KEY,
  actor_user_id uuid NOT NULL,
  tenant_id uuid NOT NULL,
  room_id uuid NOT NULL,
  old_byok_enabled boolean NOT NULL,
  new_byok_enabled boolean NOT NULL,
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, room_id, revision)
);
CREATE INDEX service_access_audit_tenant_idx ON service_access_audit(tenant_id, created_at);

INSERT INTO room_speech_profiles(tenant_id,room_id,kind,provider,model,voice,fallback_provider,fallback_model,
  deepseek_platform,prompt_mode,custom_prompt,style_requirement,credentials_encrypted)
SELECT r.tenant_id,r.id,p.kind,p.provider,p.model,p.voice,p.fallback_provider,p.fallback_model,
  p.deepseek_platform,p.prompt_mode,p.custom_prompt,p.style_requirement,NULL
FROM rooms r JOIN speech_profiles p ON p.tenant_id=r.tenant_id;
INSERT INTO room_service_access(tenant_id,room_id) SELECT tenant_id,id FROM rooms;

ALTER TABLE room_speech_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE room_speech_profiles FORCE ROW LEVEL SECURITY;
ALTER TABLE room_service_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE room_service_access FORCE ROW LEVEL SECURITY;
ALTER TABLE service_access_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE service_access_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY room_profiles_tenant ON room_speech_profiles FOR ALL TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY room_service_tenant ON room_service_access FOR ALL TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY service_audit_tenant ON service_access_audit FOR ALL TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

REVOKE ALL ON room_speech_profiles,room_service_access,platform_admins,platform_admin_audit,service_access_audit FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON room_speech_profiles,room_service_access TO livecast_app;
-- Platform administrator elevation is exclusively an operator/migration action.
GRANT SELECT ON platform_admins,platform_admin_audit TO livecast_app;
-- Audit records cannot be changed or removed by the serving role.
GRANT SELECT,INSERT ON service_access_audit TO livecast_app;
INSERT INTO schema_migrations(version) VALUES ('004_set_settings');
