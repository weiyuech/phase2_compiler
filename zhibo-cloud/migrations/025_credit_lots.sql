-- A credit's price belongs to that funded lot, never the account.
ALTER TABLE billing_streams ADD COLUMN billing_model text NOT NULL DEFAULT 'legacy'
  CHECK (billing_model IN ('legacy','lots'));
ALTER TABLE billing_streams ALTER COLUMN discount_bps DROP NOT NULL;
CREATE TABLE billing_credit_lots (
  id uuid PRIMARY KEY REFERENCES billing_ledger(id),
  tenant_id uuid NOT NULL REFERENCES billing_wallets(tenant_id),
  original_units numeric(36,0) NOT NULL CHECK (original_units > 0),
  remaining_units numeric(36,0) NOT NULL CHECK (remaining_units BETWEEN 0 AND original_units),
  reserved_units numeric(36,0) NOT NULL DEFAULT 0 CHECK (reserved_units BETWEEN 0 AND remaining_units),
  discount_bps integer NOT NULL CHECK (discount_bps BETWEEN 0 AND 10000),
  CHECK (discount_bps>0 OR remaining_units=0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id)
);
CREATE INDEX billing_credit_lots_fifo ON billing_credit_lots(tenant_id,created_at,id) WHERE remaining_units>0;
CREATE TABLE billing_stream_allocations (
  tenant_id uuid NOT NULL,
  stream_id text NOT NULL,
  sequence integer NOT NULL CHECK (sequence>=0),
  lot_id uuid NOT NULL,
  start_ms bigint,
  end_ms bigint,
  discount_bps integer NOT NULL CHECK (discount_bps BETWEEN 0 AND 10000),
  total_units numeric(36,0) NOT NULL CHECK (total_units>0),
  consumed_units numeric(36,0) NOT NULL DEFAULT 0 CHECK (consumed_units BETWEEN 0 AND total_units),
  reserved_units numeric(36,0) NOT NULL CHECK (reserved_units>=0 AND consumed_units+reserved_units<=total_units),
  PRIMARY KEY (tenant_id,stream_id,sequence),
  FOREIGN KEY (tenant_id,stream_id) REFERENCES billing_streams(tenant_id,stream_id),
  FOREIGN KEY (tenant_id,lot_id) REFERENCES billing_credit_lots(tenant_id,id),
  CHECK ((start_ms IS NULL AND end_ms IS NULL) OR (start_ms>=0 AND end_ms>start_ms))
);
-- Reconstruct FIFO ownership from actual debits, without repricing history.
-- A remaining zero-priced legacy credit requires an explicit migration decision;
-- never silently reprice it. Already dispatched zero-priced streams keep their
-- snapshot through their originally capped completion.
DO $$
DECLARE w record; c record; s record; l record; spent numeric; available numeric; need numeric; taken numeric; seq integer;
BEGIN
  FOR w IN SELECT * FROM billing_wallets LOOP
    SELECT coalesce(sum(net_units),0) INTO spent FROM billing_ledger WHERE tenant_id=w.tenant_id;
    IF (SELECT coalesce(sum(credit_units-net_units),0) FROM billing_ledger WHERE tenant_id=w.tenant_id) <> w.balance_units THEN
      RAISE EXCEPTION 'Credit lot migration: wallet and immutable ledger disagree for tenant %',w.tenant_id;
    END IF;
    FOR c IN SELECT * FROM billing_ledger WHERE tenant_id=w.tenant_id AND kind='credit' ORDER BY created_at,id LOOP
      taken := least(spent,c.credit_units);
      IF c.discount_bps=0 AND c.credit_units>taken THEN
        RAISE EXCEPTION 'Credit lot migration: remaining zero-price credit requires explicit resolution for tenant %',w.tenant_id;
      END IF;
      INSERT INTO billing_credit_lots(id,tenant_id,original_units,remaining_units,discount_bps,created_at)
        VALUES(c.id,c.tenant_id,c.credit_units,c.credit_units-taken,c.discount_bps,c.created_at);
      spent := spent-taken;
    END LOOP;
    FOR s IN SELECT * FROM billing_streams WHERE tenant_id=w.tenant_id AND NOT terminal ORDER BY created_at,stream_id LOOP
      need := s.reserved_units; seq := 0;
      FOR l IN SELECT * FROM billing_credit_lots WHERE tenant_id=w.tenant_id AND remaining_units>reserved_units ORDER BY created_at,id LOOP
        EXIT WHEN need=0;
        available := l.remaining_units-l.reserved_units; taken := least(need,available);
        INSERT INTO billing_stream_allocations(tenant_id,stream_id,sequence,lot_id,discount_bps,total_units,reserved_units)
          VALUES(w.tenant_id,s.stream_id,seq,l.id,s.discount_bps,taken,taken);
        UPDATE billing_credit_lots SET reserved_units=reserved_units+taken WHERE id=l.id;
        need := need-taken; seq := seq+1;
      END LOOP;
      IF need<>0 THEN RAISE EXCEPTION 'Credit lot migration: reservations exceed balance for tenant %',w.tenant_id; END IF;
    END LOOP;
  END LOOP;
END $$;
ALTER TABLE billing_credit_lots ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_credit_lots FORCE ROW LEVEL SECURITY;
ALTER TABLE billing_stream_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_stream_allocations FORCE ROW LEVEL SECURITY;
CREATE POLICY billing_credit_lot_scope ON billing_credit_lots TO livecast_app
  USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY billing_stream_allocation_scope ON billing_stream_allocations TO livecast_app
  USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
REVOKE ALL ON billing_credit_lots,billing_stream_allocations FROM PUBLIC,livecast_app;
GRANT SELECT,INSERT ON billing_credit_lots,billing_stream_allocations TO livecast_app;
GRANT UPDATE(remaining_units,reserved_units) ON billing_credit_lots TO livecast_app;
GRANT UPDATE(consumed_units,reserved_units) ON billing_stream_allocations TO livecast_app;
INSERT INTO schema_migrations(version) VALUES ('025_credit_lots');
