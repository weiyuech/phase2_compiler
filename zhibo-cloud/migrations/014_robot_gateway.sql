-- Physical protocol-v1 device ids are 12 hex characters, not the UUID ids used
-- by the dormant Ed25519 registry. Ownership is provisioned out of band.
CREATE TABLE robot_room_bindings (
 tenant_id uuid NOT NULL,
 room_id uuid NOT NULL,
 device_id text NOT NULL CHECK(device_id ~ '^[0-9A-F]{12}$'),
 bound_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,room_id),
 UNIQUE(device_id),
 FOREIGN KEY(tenant_id,room_id) REFERENCES rooms(tenant_id,id) ON DELETE CASCADE
);
ALTER TABLE robot_room_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE robot_room_bindings FORCE ROW LEVEL SECURITY;
CREATE POLICY robot_room_bindings_tenant ON robot_room_bindings TO livecast_app
 USING(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
 WITH CHECK(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
REVOKE ALL ON robot_room_bindings FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON robot_room_bindings TO livecast_app;
INSERT INTO schema_migrations(version) VALUES('014_robot_gateway');
