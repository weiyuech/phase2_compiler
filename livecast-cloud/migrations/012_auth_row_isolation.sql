-- Authentication identity rows are now tenant-scoped under the serving role.
-- Narrow SECURITY DEFINER functions provide only the cross-tenant lookups
-- required by login/session validation and explicitly authorized platform staff.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='livecast_auth_boundary') THEN
    CREATE ROLE livecast_auth_boundary NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END $$;
GRANT livecast_auth_boundary TO CURRENT_USER;

ALTER TABLE sessions ADD COLUMN tenant_id uuid;
UPDATE sessions s SET tenant_id=u.tenant_id FROM users u WHERE u.id=s.user_id;
ALTER TABLE sessions ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE sessions ADD CONSTRAINT sessions_tenant_fk FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE;
CREATE INDEX sessions_tenant_user_idx ON sessions(tenant_id,user_id,created_at DESC);

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY users_tenant_scope ON users FOR ALL TO livecast_app
  USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY users_auth_boundary_read ON users FOR SELECT TO livecast_auth_boundary USING (true);
-- SELECT ... FOR SHARE applies UPDATE policies too; this permits the
-- non-login boundary function to lock a user row while checking admin status.
CREATE POLICY users_auth_boundary_lock ON users FOR UPDATE TO livecast_auth_boundary
  USING (true) WITH CHECK (true);
CREATE POLICY sessions_tenant_scope ON sessions FOR ALL TO livecast_app
  USING (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
  WITH CHECK (tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY sessions_auth_boundary_read ON sessions FOR SELECT TO livecast_auth_boundary USING (true);

GRANT USAGE,CREATE ON SCHEMA public TO livecast_auth_boundary;
GRANT SELECT ON users,sessions,platform_admins,tenants TO livecast_auth_boundary;
-- PostgreSQL requires UPDATE privilege for SELECT ... FOR SHARE. This narrow
-- non-login role owns only fixed security functions and cannot be assumed by
-- either serving login.
GRANT UPDATE(id) ON users TO livecast_auth_boundary;

CREATE FUNCTION livecast_auth_user_for_login(p_email text)
RETURNS TABLE(id uuid,tenant_id uuid,name text,email text,password_hash text,platform_admin boolean)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path=pg_catalog,public AS $$
  SELECT u.id,u.tenant_id,u.name,u.email,u.password_hash,
    EXISTS(SELECT 1 FROM public.platform_admins a WHERE a.user_id=u.id)
  FROM public.users u WHERE u.email=p_email LIMIT 1
$$;

CREATE FUNCTION livecast_auth_session(p_token_hash text)
RETURNS TABLE(id uuid,tenant_id uuid,name text,email text,csrf_token text,token_hash text,platform_admin boolean)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path=pg_catalog,public AS $$
  SELECT u.id,u.tenant_id,u.name,u.email,s.csrf_token,s.token_hash,
    EXISTS(SELECT 1 FROM public.platform_admins a WHERE a.user_id=u.id)
  FROM public.sessions s JOIN public.users u ON u.id=s.user_id
  WHERE s.token_hash=p_token_hash AND s.expires_at>now() LIMIT 1
$$;

CREATE FUNCTION livecast_platform_admin_check(p_user_id uuid,p_lock_user boolean DEFAULT false)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF p_lock_user THEN
    PERFORM 1 FROM public.users WHERE id=p_user_id FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
  END IF;
  RETURN EXISTS(SELECT 1 FROM public.platform_admins WHERE user_id=p_user_id);
END $$;

CREATE FUNCTION livecast_admin_customer_page(p_actor uuid,p_audience text,p_limit integer,p_offset integer)
RETURNS TABLE(id uuid,tenant_id uuid,name text,email text,tenant_name text,created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.platform_admins WHERE user_id=p_actor) THEN
    RAISE EXCEPTION 'platform admin required' USING ERRCODE='42501';
  END IF;
  IF p_audience NOT IN ('customers','internal') OR p_limit NOT BETWEEN 1 AND 100 OR p_offset NOT BETWEEN 0 AND 1000000 THEN
    RAISE EXCEPTION 'invalid customer page' USING ERRCODE='22023';
  END IF;
  RETURN QUERY
  SELECT u.id,u.tenant_id,u.name,u.email,t.name,u.created_at
  FROM public.users u JOIN public.tenants t ON t.id=u.tenant_id
  WHERE (p_audience='internal') = EXISTS(
    SELECT 1 FROM public.users staff JOIN public.platform_admins a ON a.user_id=staff.id
    WHERE staff.tenant_id=t.id)
  ORDER BY u.created_at,u.id LIMIT p_limit OFFSET p_offset;
END $$;

ALTER FUNCTION livecast_auth_user_for_login(text) OWNER TO livecast_auth_boundary;
ALTER FUNCTION livecast_auth_session(text) OWNER TO livecast_auth_boundary;
ALTER FUNCTION livecast_platform_admin_check(uuid,boolean) OWNER TO livecast_auth_boundary;
ALTER FUNCTION livecast_admin_customer_page(uuid,text,integer,integer) OWNER TO livecast_auth_boundary;

REVOKE ALL ON FUNCTION livecast_auth_user_for_login(text),livecast_auth_session(text),
  livecast_platform_admin_check(uuid,boolean),livecast_admin_customer_page(uuid,text,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION livecast_auth_user_for_login(text),livecast_auth_session(text),
  livecast_admin_customer_page(uuid,text,integer,integer) TO livecast_app;
GRANT EXECUTE ON FUNCTION livecast_platform_admin_check(uuid,boolean) TO livecast_app,livecast_device_registry;

ALTER FUNCTION public.authorize_device_registry_admin(uuid) OWNER TO livecast_auth_boundary;
REVOKE ALL ON FUNCTION public.authorize_device_registry_admin(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.authorize_device_registry_admin(uuid) TO livecast_device_registry;

-- Remove broad identity reads and mutation privileges from serving logins.
REVOKE ALL ON users,sessions FROM livecast_app,livecast_device_registry;
GRANT SELECT(id,tenant_id,email,name,password_hash,created_at) ON users TO livecast_app;
GRANT INSERT(id,tenant_id,email,name,password_hash) ON users TO livecast_app;
GRANT SELECT(token_hash,user_id,tenant_id,csrf_token,expires_at,created_at),
  INSERT(token_hash,user_id,tenant_id,csrf_token,expires_at),DELETE ON sessions TO livecast_app;
INSERT INTO schema_migrations(version) VALUES ('012_auth_row_isolation');
