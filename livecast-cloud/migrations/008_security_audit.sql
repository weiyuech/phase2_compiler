-- Runtime events are append-only. Pruning requires a separately provisioned
-- maintenance login; never grant this role to livecast_runtime/livecast_app.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='livecast_audit_maintenance') THEN
    CREATE ROLE livecast_audit_maintenance NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END $$;

CREATE TABLE security_audit_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  category text NOT NULL CHECK (category IN ('authentication','authorization','configuration','credentials','administration','runtime')),
  event_type text NOT NULL,
  actor_user_id uuid,
  target_id uuid,
  revision bigint CHECK (revision IS NULL OR revision BETWEEN 0 AND 9007199254740991),
  outcome text NOT NULL CHECK (outcome IN ('success','denied','failure')),
  reason_code text CHECK (reason_code IN ('invalid_credentials','session_expired','permission_denied','validation_failed','provider_unavailable','quota_exceeded','audit_capacity','internal_failure')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((category,event_type) IN (
    ('authentication','auth.register'),('authentication','auth.login'),('authentication','auth.logout'),('authentication','auth.reauthentication'),('authentication','auth.session_revoked'),
    ('authorization','access.denied'),('configuration','configuration.viewed'),('configuration','configuration.updated'),
    ('credentials','credential.revealed'),('credentials','credential.updated'),('credentials','credential.cleared'),
    ('administration','account.client_config_permission_changed'),('administration','admin.customer_workspace_opened'),
    ('administration','admin.content_viewed'),('administration','admin.content_exported'),
    ('administration','admin.configuration_viewed'),('administration','admin.configuration_updated'),
    ('administration','admin.credential_revealed'),('administration','admin.function_test_run'),('administration','admin.device_binding_changed'),('administration','workspace.content_exported'),
    ('runtime','runtime.started'),('runtime','runtime.stopped'),('runtime','runtime.failed'),('runtime','function.test_run')
  ))
);
CREATE INDEX security_audit_tenant_category_created_idx ON security_audit_events(tenant_id,category,created_at,id);

-- A lock row serializes cap admission and archival for one tenant/category.
-- UPDATE privilege is needed for SELECT FOR UPDATE, never for event rows.
CREATE TABLE security_audit_locks (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  category text NOT NULL CHECK (category IN ('authentication','authorization','configuration','credentials','administration','runtime')),
  PRIMARY KEY (tenant_id,category)
);
ALTER TABLE security_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE security_audit_events FORCE ROW LEVEL SECURITY;
ALTER TABLE security_audit_locks ENABLE ROW LEVEL SECURITY;
ALTER TABLE security_audit_locks FORCE ROW LEVEL SECURITY;
CREATE POLICY security_audit_read ON security_audit_events FOR SELECT TO livecast_app,livecast_audit_maintenance
  USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY security_audit_append ON security_audit_events FOR INSERT TO livecast_app
  WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY security_audit_prune ON security_audit_events FOR DELETE TO livecast_audit_maintenance
  USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY security_audit_lock_scope ON security_audit_locks TO livecast_app,livecast_audit_maintenance
  USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
REVOKE ALL ON security_audit_events,security_audit_locks FROM PUBLIC,livecast_app,livecast_audit_maintenance;
GRANT USAGE ON SCHEMA public TO livecast_audit_maintenance;
GRANT SELECT,INSERT ON security_audit_events TO livecast_app;
GRANT SELECT,DELETE ON security_audit_events TO livecast_audit_maintenance;
GRANT SELECT,INSERT,UPDATE ON security_audit_locks TO livecast_app,livecast_audit_maintenance;
INSERT INTO schema_migrations(version) VALUES ('008_security_audit');
