-- A credit is cancelled as a record, not decremented as a number. The original
-- entry stays immutable; a reversal entry names it, and the lot it funded can
-- never be spent again.
ALTER TABLE billing_ledger ADD COLUMN revoked_units numeric(36,0) NOT NULL DEFAULT 0 CHECK (revoked_units >= 0);
ALTER TABLE billing_ledger ADD COLUMN revoked_credit_id uuid;
-- Composite key so the reversal cannot point at another tenant's credit.
ALTER TABLE billing_ledger ADD CONSTRAINT billing_ledger_tenant_id_id_key UNIQUE (tenant_id,id);
ALTER TABLE billing_ledger ADD CONSTRAINT billing_ledger_revoked_credit_fkey
  FOREIGN KEY (tenant_id,revoked_credit_id) REFERENCES billing_ledger(tenant_id,id);
-- One reversal per credit, so a repeated request returns the same entry.
CREATE UNIQUE INDEX billing_ledger_revoke_once ON billing_ledger(tenant_id,revoked_credit_id)
  WHERE revoked_credit_id IS NOT NULL;

ALTER TABLE billing_ledger DROP CONSTRAINT billing_ledger_kind_check;
ALTER TABLE billing_ledger ADD CONSTRAINT billing_ledger_kind_check CHECK (kind = ANY (ARRAY['credit','usage','revoke']));
ALTER TABLE billing_ledger DROP CONSTRAINT billing_ledger_check1;
ALTER TABLE billing_ledger ADD CONSTRAINT billing_ledger_check1 CHECK (
  (kind='credit' AND credit_units>0 AND stream_id IS NULL AND category IS NULL
    AND gross_units=0 AND duration_ms=0 AND idempotency_key IS NOT NULL
    AND revoked_units=0 AND revoked_credit_id IS NULL)
  OR (kind='usage' AND credit_units=0 AND stream_id IS NOT NULL AND category IS NOT NULL
    AND duration_ms>0 AND idempotency_key IS NULL
    AND revoked_units=0 AND revoked_credit_id IS NULL)
  OR (kind='revoke' AND credit_units=0 AND stream_id IS NULL AND category IS NULL
    AND gross_units=0 AND saved_units=0 AND net_units=0 AND duration_ms=0
    AND idempotency_key IS NULL AND revoked_units>0 AND revoked_credit_id IS NOT NULL)
);

ALTER TABLE billing_credit_lots ADD COLUMN revoked_at timestamptz;
ALTER TABLE billing_credit_lots ADD COLUMN revoked_units numeric(36,0) NOT NULL DEFAULT 0
  CHECK (revoked_units >= 0 AND revoked_units <= original_units);
ALTER TABLE billing_credit_lots ADD CONSTRAINT billing_credit_lots_revoked_check
  CHECK (revoked_at IS NULL OR remaining_units=0);
CREATE INDEX billing_credit_lots_revocable ON billing_credit_lots(tenant_id,created_at)
  WHERE revoked_at IS NULL AND remaining_units>0;
GRANT UPDATE(remaining_units,reserved_units,revoked_at,revoked_units) ON billing_credit_lots TO livecast_app;

ALTER TABLE security_audit_events DROP CONSTRAINT security_audit_events_check;
ALTER TABLE security_audit_events ADD CONSTRAINT security_audit_events_check CHECK ((category,event_type) IN (
  ('authentication','auth.register'),('authentication','auth.login'),('authentication','auth.logout'),
  ('authentication','auth.reauthentication'),('authentication','auth.session_revoked'),
  ('authorization','access.denied'),('configuration','configuration.viewed'),('configuration','configuration.updated'),
  ('credentials','credential.revealed'),('credentials','credential.updated'),('credentials','credential.cleared'),
  ('administration','account.client_config_permission_changed'),('administration','admin.customer_workspace_opened'),
  ('administration','admin.content_viewed'),('administration','admin.content_exported'),
  ('administration','admin.configuration_viewed'),('administration','admin.configuration_updated'),
  ('administration','admin.credential_revealed'),('administration','admin.function_test_run'),
  ('administration','admin.device_binding_changed'),('administration','admin.device_issued'),
  ('administration','billing.credit_added'),('administration','billing.credit_revoked'),
  ('administration','billing.discount_updated'),
  ('administration','workspace.content_exported'),('runtime','runtime.started'),
  ('runtime','runtime.stopped'),('runtime','runtime.failed'),('runtime','function.test_run')
));
INSERT INTO schema_migrations(version) VALUES ('028_credit_revocation');
