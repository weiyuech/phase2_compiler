-- Vendor-assigned boards were previously impossible to move between accounts:
-- unlink only removed the room binding and left the account assignment behind.
-- Release is additive and auditable; it never touches issued credentials.
CREATE TABLE released_vendor_devices (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  device_id text NOT NULL CHECK (device_id ~ '^[0-9A-F]{12}$'),
  device_code text NOT NULL CHECK (device_code ~ '^LC-[0-9A-F]{4}-[0-9A-F]{4}$'),
  released_by uuid NOT NULL REFERENCES users(id),
  released_at timestamptz NOT NULL DEFAULT now(),
  reason text,
  UNIQUE (tenant_id, device_id, released_at)
);
ALTER TABLE released_vendor_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE released_vendor_devices FORCE ROW LEVEL SECURITY;
CREATE POLICY released_vendor_read ON released_vendor_devices FOR SELECT TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY released_vendor_insert ON released_vendor_devices FOR INSERT TO livecast_app
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid);
REVOKE ALL ON released_vendor_devices FROM PUBLIC, livecast_app;
GRANT SELECT, INSERT ON released_vendor_devices TO livecast_app;

-- Allow the release endpoint to remove the account-level vendor assignment.
CREATE POLICY vendor_robot_delete ON vendor_robot_assignments FOR DELETE TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid);
GRANT DELETE ON vendor_robot_assignments TO livecast_app;

-- A vendor short code may be reserved with no issued device attached; that is
-- the row created by the vendor assignment trigger. Only release it when no
-- other assignment, binding or issuance still needs it.
CREATE FUNCTION livecast_release_vendor_code(p_code text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF p_code IS NULL OR p_code !~ '^LC-[0-9A-F]{4}-[0-9A-F]{4}$' THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM public.vendor_robot_assignments WHERE device_code=p_code)
     OR EXISTS (SELECT 1 FROM public.issued_robot_devices WHERE device_code=p_code)
     OR EXISTS (SELECT 1 FROM public.robot_room_bindings b
                WHERE 'LC-' || substr(b.device_id,5,4) || '-' || right(b.device_id,4) = p_code) THEN
    RETURN;
  END IF;
  DELETE FROM public.robot_code_reservations r
   WHERE r.device_code=p_code AND r.issued_device_id IS NULL;
END $$;
ALTER FUNCTION livecast_release_vendor_code(text) OWNER TO livecast_auth_boundary;
REVOKE ALL ON FUNCTION livecast_release_vendor_code(text) FROM PUBLIC, livecast_app;
GRANT EXECUTE ON FUNCTION livecast_release_vendor_code(text) TO livecast_app;
CREATE POLICY vendor_robot_boundary ON vendor_robot_assignments FOR ALL TO livecast_auth_boundary USING (true) WITH CHECK (true);
GRANT SELECT ON vendor_robot_assignments TO livecast_auth_boundary;
CREATE POLICY code_reservation_boundary ON robot_code_reservations FOR ALL TO livecast_auth_boundary USING (true) WITH CHECK (true);
GRANT SELECT, DELETE ON robot_code_reservations TO livecast_auth_boundary;
CREATE POLICY issued_robot_boundary_delete ON issued_robot_devices FOR SELECT TO livecast_auth_boundary USING (true);
GRANT SELECT ON issued_robot_devices TO livecast_auth_boundary;
CREATE POLICY binding_boundary ON robot_room_bindings FOR SELECT TO livecast_auth_boundary USING (true);
GRANT SELECT ON robot_room_bindings TO livecast_auth_boundary;

INSERT INTO schema_migrations(version) VALUES ('035_vendor_device_release');
