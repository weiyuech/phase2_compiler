CREATE TABLE room_programs (
 tenant_id uuid NOT NULL REFERENCES tenants(id), room_id uuid NOT NULL,
 mode text NOT NULL DEFAULT 'point' CHECK(mode IN ('point','stationary')),
 stationary_text text NOT NULL DEFAULT '' CHECK(length(stationary_text)<=50000),
 barrage_knowledge text NOT NULL DEFAULT '' CHECK(length(barrage_knowledge)<=50000),
 revision bigint NOT NULL DEFAULT 0 CHECK(revision BETWEEN 0 AND 9007199254740991),
 PRIMARY KEY(tenant_id,room_id), FOREIGN KEY(tenant_id,room_id) REFERENCES rooms(tenant_id,id) ON DELETE CASCADE
);
CREATE TABLE account_prompts (
 tenant_id uuid NOT NULL REFERENCES tenants(id), kind text NOT NULL CHECK(kind IN ('point','stationary','transit','barrage_filter','barrage_named','barrage_general')),
 mode text NOT NULL CHECK(mode IN ('default','custom')), content text NOT NULL DEFAULT '' CHECK(length(content)<=32000),
 revision bigint NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
 PRIMARY KEY(tenant_id,kind), CHECK(mode!='custom' OR length(trim(content))>0)
);
CREATE TABLE prompt_audit (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL, actor_user_id uuid NOT NULL, kind text NOT NULL,
 mode text NOT NULL, content_hash text NOT NULL, revision bigint NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE room_programs ENABLE ROW LEVEL SECURITY;
ALTER TABLE room_programs FORCE ROW LEVEL SECURITY;
ALTER TABLE account_prompts ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_prompts FORCE ROW LEVEL SECURITY;
ALTER TABLE prompt_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE prompt_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY program_tenant ON room_programs TO livecast_app USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid) WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY prompt_tenant ON account_prompts TO livecast_app USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid) WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY prompt_audit_tenant ON prompt_audit TO livecast_app USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid) WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
REVOKE ALL ON room_programs,account_prompts,prompt_audit FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON room_programs,account_prompts TO livecast_app;
GRANT SELECT,INSERT ON prompt_audit TO livecast_app;
-- Legacy customer prompt columns are retained as historical data only. They
-- are not promoted to platform-approved account templates or used at runtime.
INSERT INTO schema_migrations(version) VALUES ('006_program_prompts');
