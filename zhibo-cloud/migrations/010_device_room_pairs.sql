-- Additive foundation only. Existing rooms and URLs remain untouched/unbound.
-- The web login must never be a member of this management/gateway role.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='livecast_device_registry') THEN
    CREATE ROLE livecast_device_registry NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END $$;

-- Only this narrow function may lock an administrator's user row. The registry
-- role receives no user-table mutation privilege. The operator's grant/revoke
-- transaction locks the same row, keeping membership stable until commit.
CREATE FUNCTION authorize_device_registry_admin(actor_user_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM 1 FROM public.users WHERE id=actor_user_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Platform administrator required' USING ERRCODE='42501';
  END IF;
  PERFORM 1 FROM public.platform_admins WHERE user_id=actor_user_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Platform administrator required' USING ERRCODE='42501';
  END IF;
END $$;
REVOKE ALL ON FUNCTION authorize_device_registry_admin(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION authorize_device_registry_admin(uuid) TO livecast_device_registry;

CREATE TABLE device_identities (
  id uuid PRIMARY KEY,
  public_key_pem text NOT NULL CHECK (length(public_key_pem) BETWEEN 60 AND 512),
  public_key_fingerprint text NOT NULL UNIQUE CHECK (public_key_fingerprint ~ '^[a-f0-9]{64}$'),
  provisioned_by uuid NOT NULL REFERENCES users(id),
  authenticated_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);
CREATE TABLE device_authentication_challenges (
  device_id uuid PRIMARY KEY REFERENCES device_identities(id),
  challenge_id uuid NOT NULL UNIQUE,
  nonce text NOT NULL CHECK (nonce ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at AND expires_at <= created_at + INTERVAL '2 minutes')
);
CREATE TABLE room_device_pairs (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  room_id uuid NOT NULL,
  device_id uuid NOT NULL UNIQUE REFERENCES device_identities(id),
  douyin_room_id text NOT NULL UNIQUE CHECK (douyin_room_id ~ '^[0-9]{5,25}$'),
  bound_by uuid NOT NULL REFERENCES users(id),
  bound_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,room_id),
  FOREIGN KEY (tenant_id,room_id) REFERENCES rooms(tenant_id,id) ON DELETE RESTRICT
);

-- A device has no tenant/room columns to self-declare. Only the management role
-- can bind it, and even that role must present an authenticated, unrevoked record.
CREATE FUNCTION validate_room_device_pair() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM device_identities WHERE id=NEW.device_id
    AND authenticated_at IS NOT NULL AND revoked_at IS NULL FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Device identity is not authenticated or has been revoked' USING ERRCODE='23514';
  END IF;
  PERFORM 1 FROM rooms WHERE tenant_id=NEW.tenant_id AND id=NEW.room_id
    AND live_url='https://live.douyin.com/' || NEW.douyin_room_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Room URL does not match the canonical Douyin room' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER validate_room_device_pair BEFORE INSERT OR UPDATE ON room_device_pairs
  FOR EACH ROW EXECUTE FUNCTION validate_room_device_pair();

-- Existing room-edit endpoints cannot silently change an established pairing.
CREATE FUNCTION preserve_paired_room_url() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM room_device_pairs WHERE tenant_id=OLD.tenant_id AND room_id=OLD.id
    AND NEW.live_url IS DISTINCT FROM 'https://live.douyin.com/' || douyin_room_id) THEN
    RAISE EXCEPTION 'Unbind the device before changing the Douyin room' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER preserve_paired_room_url BEFORE UPDATE OF live_url ON rooms
  FOR EACH ROW EXECUTE FUNCTION preserve_paired_room_url();

ALTER TABLE device_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_identities FORCE ROW LEVEL SECURITY;
ALTER TABLE device_authentication_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_authentication_challenges FORCE ROW LEVEL SECURITY;
ALTER TABLE room_device_pairs ENABLE ROW LEVEL SECURITY;
ALTER TABLE room_device_pairs FORCE ROW LEVEL SECURITY;
CREATE POLICY device_identity_management ON device_identities TO livecast_device_registry USING (true) WITH CHECK (true);
CREATE POLICY device_challenge_management ON device_authentication_challenges TO livecast_device_registry USING (true) WITH CHECK (true);
CREATE POLICY room_device_pairs_read ON room_device_pairs FOR SELECT TO livecast_app
  USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY room_device_pairs_management ON room_device_pairs TO livecast_device_registry
  USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY device_registry_rooms ON rooms TO livecast_device_registry
  USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY device_registry_audit_read ON security_audit_events FOR SELECT TO livecast_device_registry
  USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY device_registry_audit_append ON security_audit_events FOR INSERT TO livecast_device_registry
  WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY device_registry_audit_lock ON security_audit_locks TO livecast_device_registry
  USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
REVOKE ALL ON device_identities,device_authentication_challenges,room_device_pairs FROM PUBLIC,livecast_app;
REVOKE ALL ON FUNCTION validate_room_device_pair(),preserve_paired_room_url() FROM PUBLIC;
GRANT SELECT ON room_device_pairs TO livecast_app;
GRANT USAGE ON SCHEMA public TO livecast_device_registry;
GRANT SELECT,INSERT,UPDATE,DELETE ON device_identities,device_authentication_challenges,room_device_pairs TO livecast_device_registry;
GRANT SELECT ON rooms TO livecast_device_registry;
GRANT UPDATE(live_url,updated_at) ON rooms TO livecast_device_registry;
GRANT SELECT,INSERT ON security_audit_events TO livecast_device_registry;
GRANT SELECT,INSERT,UPDATE ON security_audit_locks TO livecast_device_registry;
INSERT INTO schema_migrations(version) VALUES ('010_device_room_pairs');
