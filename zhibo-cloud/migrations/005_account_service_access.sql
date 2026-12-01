-- BYOK entitlement belongs to an account/workspace. Settings and encrypted
-- credentials stay in room_speech_profiles and are never copied or combined.
CREATE TABLE account_service_access (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  byok_enabled boolean NOT NULL DEFAULT false,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE account_service_audit (
  id uuid PRIMARY KEY,
  actor_user_id uuid NOT NULL,
  tenant_id uuid NOT NULL,
  old_byok_enabled boolean NOT NULL,
  new_byok_enabled boolean NOT NULL,
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, revision)
);
CREATE INDEX account_service_audit_tenant_idx ON account_service_audit(tenant_id, created_at);

-- Preserve an existing grant: any enabled set enables its entire account.
-- Accounts with no old grant remain disabled, including accounts with no sets.
INSERT INTO account_service_access(tenant_id,byok_enabled,revision)
SELECT t.id,coalesce(bool_or(s.byok_enabled),false),coalesce(max(s.revision),0)
FROM tenants t LEFT JOIN room_service_access s ON s.tenant_id=t.id GROUP BY t.id;

ALTER TABLE account_service_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_service_access FORCE ROW LEVEL SECURITY;
ALTER TABLE account_service_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_service_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY account_service_tenant ON account_service_access FOR ALL TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY account_service_audit_tenant ON account_service_audit FOR ALL TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
REVOKE ALL ON account_service_access,account_service_audit FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON account_service_access TO livecast_app;
GRANT SELECT,INSERT ON account_service_audit TO livecast_app;

-- Historical records remain available only to database operators. Runtime
-- code cannot read, mutate or fall back to the retired per-room entitlement.
REVOKE ALL ON room_service_access,service_access_audit FROM livecast_app;
INSERT INTO schema_migrations(version) VALUES ('005_account_service_access');
