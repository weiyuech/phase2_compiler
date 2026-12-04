-- Token revocation follows RFC 7009: invalidation is immediate and the token
-- cannot be used again. We implement it by removing the live issuance row and
-- keeping an audit tombstone, which has two useful properties:
--   1. The authentication function cannot find the old hash, so revocation is
--      effective even if the application image is rolled back.
--   2. The schema change is purely additive: an old image keeps working.
CREATE TABLE revoked_robot_devices (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  device_id text NOT NULL CHECK (device_id ~ '^[0-9A-F]{12}$'),
  device_code text NOT NULL CHECK (device_code ~ '^LC-[0-9A-F]{4}-[0-9A-F]{4}$'),
  name text NOT NULL,
  -- Burned hash: sha256 of the original hash, never a value that can
  -- authenticate a robot. Kept only for audit correlation.
  token_hash_burned text NOT NULL CHECK (token_hash_burned ~ '^[0-9a-f]{64}$'),
  revoked_by uuid NOT NULL REFERENCES users(id),
  revoked_at timestamptz NOT NULL DEFAULT now(),
  reason text,
  UNIQUE (tenant_id, device_id, revoked_at)
);
ALTER TABLE revoked_robot_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE revoked_robot_devices FORCE ROW LEVEL SECURITY;
CREATE POLICY revoked_robot_read ON revoked_robot_devices FOR SELECT TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY revoked_robot_insert ON revoked_robot_devices FOR INSERT TO livecast_app
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY revoked_robot_boundary ON revoked_robot_devices FOR ALL TO livecast_auth_boundary USING (true) WITH CHECK (true);
REVOKE ALL ON revoked_robot_devices FROM PUBLIC, livecast_app;
GRANT SELECT, INSERT ON revoked_robot_devices TO livecast_app;
GRANT SELECT, INSERT, DELETE, UPDATE ON revoked_robot_devices TO livecast_auth_boundary;

-- A revoked short code must be freed so another account can issue the same
-- board. The reservation table is owned by the auth boundary role.
CREATE FUNCTION livecast_release_robot_code(p_code text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF p_code IS NULL OR p_code !~ '^LC-[0-9A-F]{4}-[0-9A-F]{4}$' THEN RETURN; END IF;
  DELETE FROM public.robot_code_reservations r
   WHERE r.device_code = p_code
     AND r.issued_device_id IS NOT NULL
     AND r.issued_tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid;
END $$;
ALTER FUNCTION livecast_release_robot_code(text) OWNER TO livecast_auth_boundary;
REVOKE ALL ON FUNCTION livecast_release_robot_code(text) FROM PUBLIC, livecast_app;
GRANT EXECUTE ON FUNCTION livecast_release_robot_code(text) TO livecast_app;
-- The boundary role owns the release function and needs DELETE on reservations.
GRANT DELETE ON robot_code_reservations TO livecast_auth_boundary;

-- The revocation endpoint deletes the live issuance inside the tenant tx.
CREATE POLICY issued_robot_delete ON issued_robot_devices FOR DELETE TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id',true),'')::uuid);
GRANT DELETE ON issued_robot_devices TO livecast_app;

INSERT INTO schema_migrations(version) VALUES ('034_device_revocation');
