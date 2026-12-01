-- Full IDs occupy a single slot. An unresolved short code reserves all 65536
-- possible prefixes for its suffix until the physical identity is confirmed.
CREATE TABLE vendor_robot_assignments (
 id uuid PRIMARY KEY,
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 device_code text NOT NULL CHECK (device_code ~ '^LC-[0-9A-F]{4}-[0-9A-F]{4}$'),
 device_id text CHECK (device_id ~ '^[0-9A-F]{12}$' AND device_code='LC-' || substr(device_id,5,4) || '-' || right(device_id,4)),
 matched boolean NOT NULL DEFAULT false CHECK (NOT matched OR device_id IS NOT NULL),
 UNIQUE(tenant_id,id),
 EXCLUDE USING gist (
   int8range(
     (('x' || substr(device_code,4,4) || right(device_code,4))::bit(32)::bigint << 16)
       + coalesce(('x' || left(device_id,4))::bit(16)::bigint,0),
     (('x' || substr(device_code,4,4) || right(device_code,4))::bit(32)::bigint << 16)
       + coalesce(('x' || left(device_id,4))::bit(16)::bigint+1,65536)
   ) WITH &&
 )
);
ALTER TABLE vendor_robot_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE vendor_robot_assignments FORCE ROW LEVEL SECURITY;
CREATE POLICY vendor_robot_tenant ON vendor_robot_assignments TO livecast_app
 USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
 WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
REVOKE ALL ON vendor_robot_assignments FROM PUBLIC;
GRANT SELECT,INSERT ON vendor_robot_assignments TO livecast_app;
GRANT UPDATE(device_id,matched) ON vendor_robot_assignments TO livecast_app;

-- Both transports use the original unique room slot. Vendor observations never
-- become device credentials or native gateway binding identifiers.
ALTER TABLE robot_room_bindings ALTER COLUMN device_id DROP NOT NULL,
 ADD COLUMN vendor_assignment_id uuid UNIQUE,
 ADD CHECK (num_nonnulls(device_id,vendor_assignment_id)=1),
 ADD FOREIGN KEY(tenant_id,vendor_assignment_id) REFERENCES vendor_robot_assignments(tenant_id,id);
INSERT INTO schema_migrations(version) VALUES('017_vendor_robot_assignments');
