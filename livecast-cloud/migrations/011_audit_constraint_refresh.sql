-- Refresh CHECK constraints for databases that applied the first 008 draft
-- before auth.register, function.test_run, and audit_capacity were added.
ALTER TABLE security_audit_events DROP CONSTRAINT IF EXISTS security_audit_events_reason_code_check;
ALTER TABLE security_audit_events ADD CONSTRAINT security_audit_events_reason_code_check
  CHECK (reason_code IS NULL OR reason_code IN (
    'invalid_credentials','session_expired','permission_denied','validation_failed',
    'provider_unavailable','quota_exceeded','audit_capacity','internal_failure'
  ));

ALTER TABLE security_audit_events DROP CONSTRAINT IF EXISTS security_audit_events_check;
ALTER TABLE security_audit_events ADD CONSTRAINT security_audit_events_check CHECK ((category,event_type) IN (
  ('authentication','auth.register'),('authentication','auth.login'),('authentication','auth.logout'),
  ('authentication','auth.reauthentication'),('authentication','auth.session_revoked'),
  ('authorization','access.denied'),('configuration','configuration.viewed'),('configuration','configuration.updated'),
  ('credentials','credential.revealed'),('credentials','credential.updated'),('credentials','credential.cleared'),
  ('administration','account.client_config_permission_changed'),('administration','admin.customer_workspace_opened'),
  ('administration','admin.content_viewed'),('administration','admin.content_exported'),
  ('administration','admin.configuration_viewed'),('administration','admin.configuration_updated'),
  ('administration','admin.credential_revealed'),('administration','admin.function_test_run'),
  ('administration','admin.device_binding_changed'),('administration','workspace.content_exported'),('runtime','runtime.started'),
  ('runtime','runtime.stopped'),('runtime','runtime.failed'),('runtime','function.test_run')
));
INSERT INTO schema_migrations(version) VALUES ('011_audit_constraint_refresh');
