-- Exact internal denomination: 36,000,000,000 units = one 喵飞豆.
-- All supported millisecond rates remain integral after basis-point discounts.
CREATE TABLE billing_wallets (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  balance_units numeric(36,0) NOT NULL DEFAULT 0 CHECK (balance_units >= 0),
  discount_bps integer NOT NULL DEFAULT 10000 CHECK (discount_bps BETWEEN 0 AND 10000),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  first_topup_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE billing_streams (
  tenant_id uuid NOT NULL REFERENCES billing_wallets(tenant_id),
  stream_id text NOT NULL CHECK (length(stream_id) BETWEEN 1 AND 128),
  room_id uuid,
  room_snapshot_id uuid NOT NULL,
  room_name text NOT NULL,
  category text NOT NULL CHECK (category IN ('mp3','tts','barrage')),
  duration_ms bigint NOT NULL CHECK (duration_ms BETWEEN 1 AND 86400000),
  allowed_duration_ms bigint NOT NULL CHECK (allowed_duration_ms > 0 AND allowed_duration_ms <= duration_ms),
  played_ms bigint NOT NULL DEFAULT 0 CHECK (played_ms >= 0 AND played_ms <= allowed_duration_ms),
  rate_units_per_ms bigint NOT NULL CHECK (rate_units_per_ms > 0),
  discount_bps integer NOT NULL CHECK (discount_bps BETWEEN 0 AND 10000),
  reserved_units numeric(36,0) NOT NULL CHECK (reserved_units >= 0),
  device_id text NOT NULL DEFAULT '' CHECK (length(device_id) <= 160),
  transport text NOT NULL DEFAULT '' CHECK (length(transport) <= 40),
  terminal boolean NOT NULL DEFAULT false,
  reason text NOT NULL DEFAULT '' CHECK (length(reason) <= 120),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,stream_id),
  FOREIGN KEY (tenant_id,room_id) REFERENCES rooms(tenant_id,id) ON DELETE SET NULL (room_id)
);
CREATE INDEX billing_streams_reservations ON billing_streams(tenant_id) WHERE NOT terminal;

-- Serving roles may only append. Account/room removal cannot erase money history.
CREATE TABLE billing_ledger (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES billing_wallets(tenant_id),
  kind text NOT NULL CHECK (kind IN ('credit','usage')),
  stream_id text,
  category text CHECK (category IN ('mp3','tts','barrage')),
  room_snapshot_id uuid,
  room_name text,
  duration_ms bigint NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  gross_units numeric(36,0) NOT NULL DEFAULT 0 CHECK (gross_units >= 0),
  discount_bps integer NOT NULL CHECK (discount_bps BETWEEN 0 AND 10000),
  saved_units numeric(36,0) NOT NULL DEFAULT 0 CHECK (saved_units >= 0),
  net_units numeric(36,0) NOT NULL DEFAULT 0 CHECK (net_units >= 0 AND net_units = gross_units-saved_units),
  credit_units numeric(36,0) NOT NULL DEFAULT 0 CHECK (credit_units >= 0),
  balance_units numeric(36,0) NOT NULL CHECK (balance_units >= 0),
  idempotency_key text CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  actor_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id,stream_id) REFERENCES billing_streams(tenant_id,stream_id),
  UNIQUE (tenant_id,idempotency_key),
  CHECK ((kind='credit' AND credit_units>0 AND stream_id IS NULL AND category IS NULL
    AND gross_units=0 AND duration_ms=0 AND idempotency_key IS NOT NULL)
    OR (kind='usage' AND credit_units=0 AND stream_id IS NOT NULL AND category IS NOT NULL
    AND duration_ms>0 AND idempotency_key IS NULL))
);
CREATE INDEX billing_ledger_tenant_date ON billing_ledger(tenant_id,created_at DESC,id DESC);

ALTER TABLE billing_wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_wallets FORCE ROW LEVEL SECURITY;
ALTER TABLE billing_streams ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_streams FORCE ROW LEVEL SECURITY;
ALTER TABLE billing_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_ledger FORCE ROW LEVEL SECURITY;
CREATE POLICY billing_wallet_scope ON billing_wallets TO livecast_app
  USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY billing_stream_scope ON billing_streams TO livecast_app
  USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY billing_ledger_read ON billing_ledger FOR SELECT TO livecast_app
  USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY billing_ledger_append ON billing_ledger FOR INSERT TO livecast_app
  WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
REVOKE ALL ON billing_wallets,billing_streams,billing_ledger FROM PUBLIC,livecast_app;
GRANT SELECT,INSERT,UPDATE ON billing_wallets TO livecast_app;
GRANT SELECT,INSERT ON billing_streams,billing_ledger TO livecast_app;
GRANT UPDATE(played_ms,reserved_units,terminal,reason,updated_at) ON billing_streams TO livecast_app;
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
  ('administration','billing.credit_added'),('administration','billing.discount_updated'),
  ('administration','workspace.content_exported'),('runtime','runtime.started'),
  ('runtime','runtime.stopped'),('runtime','runtime.failed'),('runtime','function.test_run')
));
INSERT INTO schema_migrations(version) VALUES ('024_miaofei_beans');
