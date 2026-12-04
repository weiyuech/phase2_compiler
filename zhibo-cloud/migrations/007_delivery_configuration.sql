-- Individual deliveries, not a shared platform credential pool.
ALTER TABLE room_speech_profiles ADD COLUMN connection_options jsonb NOT NULL DEFAULT '{}';
ALTER TABLE room_speech_profiles ADD COLUMN revision bigint NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991);
CREATE TABLE managed_room_profiles (LIKE room_speech_profiles INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING INDEXES);
ALTER TABLE managed_room_profiles ADD FOREIGN KEY (tenant_id,room_id) REFERENCES rooms(tenant_id,id) ON DELETE CASCADE;
CREATE TABLE room_service_selection (
 tenant_id uuid NOT NULL REFERENCES tenants(id), room_id uuid NOT NULL,
 source text NOT NULL DEFAULT 'managed' CHECK(source IN ('managed','byok')),
 revision bigint NOT NULL DEFAULT 0 CHECK(revision BETWEEN 0 AND 9007199254740991),
 PRIMARY KEY(tenant_id,room_id), FOREIGN KEY(tenant_id,room_id) REFERENCES rooms(tenant_id,id) ON DELETE CASCADE
);
-- Preserve existing explicit service use, but future grants do not switch rooms.
INSERT INTO room_service_selection(tenant_id,room_id,source)
 SELECT r.tenant_id,r.id,CASE WHEN coalesce(a.byok_enabled,false) THEN 'byok' ELSE 'managed' END
 FROM rooms r LEFT JOIN account_service_access a ON a.tenant_id=r.tenant_id;
CREATE TABLE delivery_config_audit (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL, room_id uuid NOT NULL, actor_user_id uuid NOT NULL,
 action text NOT NULL, source text NOT NULL, kind text, revision bigint NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE managed_room_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE managed_room_profiles FORCE ROW LEVEL SECURITY;
ALTER TABLE room_service_selection ENABLE ROW LEVEL SECURITY;
ALTER TABLE room_service_selection FORCE ROW LEVEL SECURITY;
ALTER TABLE delivery_config_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_config_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY managed_profiles_tenant ON managed_room_profiles TO livecast_app
 USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
 WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY selection_tenant ON room_service_selection TO livecast_app
 USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
 WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY delivery_audit_tenant ON delivery_config_audit TO livecast_app
 USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
 WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
REVOKE ALL ON managed_room_profiles,room_service_selection,delivery_config_audit FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON managed_room_profiles,room_service_selection TO livecast_app;
GRANT SELECT,INSERT ON delivery_config_audit TO livecast_app;
INSERT INTO schema_migrations(version) VALUES ('007_delivery_configuration');
