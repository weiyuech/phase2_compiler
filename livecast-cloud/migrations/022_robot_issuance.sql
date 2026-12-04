CREATE TABLE issued_robot_devices (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  device_id text NOT NULL UNIQUE CHECK (device_id ~ '^[0-9A-F]{12}$'),
  device_code text GENERATED ALWAYS AS ('LC-' || substr(device_id,5,4) || '-' || right(device_id,4)) STORED UNIQUE,
  name text NOT NULL CHECK (name=btrim(name) AND length(name) BETWEEN 1 AND 80),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  issued_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX issued_robot_tenant_idx ON issued_robot_devices(tenant_id,device_id);
ALTER TABLE issued_robot_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE issued_robot_devices FORCE ROW LEVEL SECURITY;
CREATE POLICY issued_robot_read ON issued_robot_devices FOR SELECT TO livecast_app
  USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY issued_robot_insert ON issued_robot_devices FOR INSERT TO livecast_app
  WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid
    AND public.livecast_platform_admin_check(issued_by,true));
CREATE POLICY issued_robot_boundary_read ON issued_robot_devices FOR SELECT TO livecast_auth_boundary USING (true);
REVOKE ALL ON issued_robot_devices FROM PUBLIC,livecast_app;
GRANT SELECT(id,tenant_id,device_id,device_code,name,created_at),
  INSERT(id,tenant_id,device_id,name,token_hash,issued_by) ON issued_robot_devices TO livecast_app;
GRANT SELECT(tenant_id,device_id,device_code,name,token_hash) ON issued_robot_devices TO livecast_auth_boundary;

-- A physical short code is either legacy (possibly several old full IDs) or
-- reserved by one issued board for its entire lifetime. Both namespaces write
-- this same unique index, including simultaneous writes in different tenants.
CREATE TABLE robot_code_reservations (
  device_code text PRIMARY KEY CHECK (device_code ~ '^LC-[0-9A-F]{4}-[0-9A-F]{4}$'),
  issued_device_id text,
  issued_tenant_id uuid,
  CHECK ((issued_device_id IS NULL)=(issued_tenant_id IS NULL))
);
-- Hold off new legacy assignments until both their existing reservations and
-- the triggers for future writes become visible in the same migration commit.
LOCK TABLE vendor_robot_assignments,robot_room_bindings IN SHARE ROW EXCLUSIVE MODE;
CREATE POLICY vendor_reservation_backfill ON vendor_robot_assignments FOR SELECT TO CURRENT_USER USING (true);
CREATE POLICY binding_reservation_backfill ON robot_room_bindings FOR SELECT TO CURRENT_USER USING (true);
INSERT INTO robot_code_reservations(device_code)
  SELECT device_code FROM vendor_robot_assignments
  UNION SELECT 'LC-' || substr(device_id,5,4) || '-' || right(device_id,4)
    FROM robot_room_bindings WHERE device_id IS NOT NULL;
DROP POLICY vendor_reservation_backfill ON vendor_robot_assignments;
DROP POLICY binding_reservation_backfill ON robot_room_bindings;
ALTER TABLE robot_code_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE robot_code_reservations FORCE ROW LEVEL SECURITY;
CREATE POLICY robot_code_boundary ON robot_code_reservations TO livecast_auth_boundary USING (true) WITH CHECK (true);
REVOKE ALL ON robot_code_reservations FROM PUBLIC,livecast_app;
GRANT SELECT,INSERT,UPDATE(device_code) ON robot_code_reservations TO livecast_auth_boundary;

CREATE FUNCTION livecast_reserve_robot_code() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  code text;
  native_binding boolean := TG_TABLE_NAME='robot_room_bindings';
BEGIN
  IF TG_TABLE_NAME='issued_robot_devices' THEN
    INSERT INTO public.robot_code_reservations(device_code,issued_device_id,issued_tenant_id)
      VALUES (NEW.device_code,NEW.device_id,NEW.tenant_id);
    RETURN NEW;
  END IF;
  IF native_binding THEN
    IF NEW.device_id IS NULL THEN RETURN NEW; END IF;
    code := 'LC-' || substr(NEW.device_id,5,4) || '-' || right(NEW.device_id,4);
  ELSE
    code := NEW.device_code;
  END IF;
  INSERT INTO public.robot_code_reservations AS r(device_code) VALUES(code)
    ON CONFLICT(device_code) DO UPDATE SET device_code=EXCLUDED.device_code
      WHERE r.issued_device_id IS NULL OR
        (native_binding AND r.issued_device_id=NEW.device_id AND r.issued_tenant_id=NEW.tenant_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'device code already reserved' USING ERRCODE='23505'; END IF;
  RETURN NEW;
END $$;
ALTER FUNCTION livecast_reserve_robot_code() OWNER TO livecast_auth_boundary;
REVOKE ALL ON FUNCTION livecast_reserve_robot_code() FROM PUBLIC,livecast_app;
-- AFTER INSERT sees the generated device_code and still rolls back the write on conflict.
CREATE TRIGGER issued_reserve_code AFTER INSERT ON issued_robot_devices
  FOR EACH ROW EXECUTE FUNCTION livecast_reserve_robot_code();
CREATE TRIGGER vendor_reserve_code BEFORE INSERT OR UPDATE OF device_id,device_code ON vendor_robot_assignments
  FOR EACH ROW EXECUTE FUNCTION livecast_reserve_robot_code();
CREATE TRIGGER binding_reserve_code BEFORE INSERT OR UPDATE OF device_id,tenant_id ON robot_room_bindings
  FOR EACH ROW EXECUTE FUNCTION livecast_reserve_robot_code();

CREATE FUNCTION livecast_authenticate_robot(p_device_id text,p_digest text)
RETURNS TABLE(device_id text,device_code text,tenant_id uuid,name text)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path=pg_catalog AS $$
  SELECT r.device_id,r.device_code,r.tenant_id,r.name FROM public.issued_robot_devices r
  WHERE r.device_id=p_device_id AND r.token_hash=p_digest
$$;
CREATE FUNCTION livecast_admin_lookup_robot(p_actor uuid,p_value text)
RETURNS TABLE(device_id text,device_code text,tenant_id uuid,name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NOT public.livecast_platform_admin_check(p_actor,true) THEN
    RAISE EXCEPTION 'platform admin required' USING ERRCODE='42501';
  END IF;
  RETURN QUERY SELECT r.device_id,r.device_code,r.tenant_id,r.name FROM public.issued_robot_devices r
    WHERE r.device_id=p_value OR r.device_code=p_value;
END $$;
CREATE FUNCTION livecast_robot_inventory_overlaps(p_codes text[])
RETURNS boolean LANGUAGE sql SECURITY DEFINER STABLE SET search_path=pg_catalog AS $$
  SELECT cardinality(p_codes)>256 OR EXISTS (
    SELECT 1 FROM public.issued_robot_devices r WHERE r.device_code=ANY(p_codes))
$$;
ALTER FUNCTION livecast_authenticate_robot(text,text) OWNER TO livecast_auth_boundary;
ALTER FUNCTION livecast_admin_lookup_robot(uuid,text) OWNER TO livecast_auth_boundary;
ALTER FUNCTION livecast_robot_inventory_overlaps(text[]) OWNER TO livecast_auth_boundary;
REVOKE ALL ON FUNCTION livecast_authenticate_robot(text,text),livecast_admin_lookup_robot(uuid,text),
  livecast_robot_inventory_overlaps(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION livecast_authenticate_robot(text,text),livecast_admin_lookup_robot(uuid,text),
  livecast_robot_inventory_overlaps(text[]) TO livecast_app;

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
  ('administration','workspace.content_exported'),('runtime','runtime.started'),
  ('runtime','runtime.stopped'),('runtime','runtime.failed'),('runtime','function.test_run')
));
INSERT INTO schema_migrations(version) VALUES ('022_robot_issuance');
