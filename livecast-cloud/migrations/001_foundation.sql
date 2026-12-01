CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'livecast_app') THEN
    CREATE ROLE livecast_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END $$;

CREATE TABLE tenants (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE users (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  email text NOT NULL UNIQUE CHECK (length(email) <= 254 AND email = lower(email)),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_idx ON sessions(user_id);
CREATE INDEX sessions_expiry_idx ON sessions(expires_at);

CREATE TABLE rooms (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  live_url text NOT NULL DEFAULT '' CHECK (length(live_url) <= 2048),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE INDEX rooms_tenant_idx ON rooms(tenant_id);
CREATE TABLE points (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  room_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  body text NOT NULL DEFAULT '' CHECK (length(body) <= 50000),
  play_mode text NOT NULL DEFAULT 'tts' CHECK (play_mode IN ('tts', 'mp3')),
  enabled boolean NOT NULL DEFAULT true,
  sort integer NOT NULL DEFAULT 0 CHECK (sort BETWEEN 0 AND 10000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, room_id) REFERENCES rooms(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX points_room_idx ON points(tenant_id, room_id);
CREATE TABLE speech_profiles (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  kind text NOT NULL CHECK (kind IN ('cruise', 'transit', 'barrage')),
  provider text NOT NULL DEFAULT 'doubao' CHECK (provider IN ('doubao', 'deepseek', 'qwen')),
  model text NOT NULL DEFAULT '' CHECK (length(model) <= 120),
  voice text NOT NULL DEFAULT '' CHECK (length(voice) <= 120),
  prompt_mode text NOT NULL DEFAULT 'default' CHECK (prompt_mode IN ('default', 'custom')),
  custom_prompt text NOT NULL DEFAULT '' CHECK (length(custom_prompt) <= 32000),
  style_requirement text NOT NULL DEFAULT '' CHECK (length(style_requirement) <= 1000),
  credentials_encrypted text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, kind)
);

ALTER TABLE rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE rooms FORCE ROW LEVEL SECURITY;
ALTER TABLE points ENABLE ROW LEVEL SECURITY;
ALTER TABLE points FORCE ROW LEVEL SECURITY;
ALTER TABLE speech_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE speech_profiles FORCE ROW LEVEL SECURITY;
CREATE POLICY rooms_tenant ON rooms FOR ALL TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY points_tenant ON points FOR ALL TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY profiles_tenant ON speech_profiles FOR ALL TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

REVOKE ALL ON tenants, users, sessions, rooms, points, speech_profiles FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO livecast_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON tenants, users, sessions, rooms, points, speech_profiles TO livecast_app;
INSERT INTO schema_migrations(version) VALUES ('001_foundation');
