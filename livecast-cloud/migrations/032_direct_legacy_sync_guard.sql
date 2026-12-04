-- 031 exposes every tenant's private robot URL through one SECURITY DEFINER
-- function granted to livecast_app. That is the role every tenant transaction
-- runs under, so the function must refuse to answer unless the backend startup
-- path explicitly opts in with a transaction-local flag. Tenant-scoped requests
-- never set it, so a misused call returns zero rows instead of leaking the
-- 有人 private-network path of another customer.
CREATE OR REPLACE FUNCTION public.livecast_direct_legacy_urls()
RETURNS TABLE(tenant_id uuid, room_id uuid, device_id text, ws_url text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT r.tenant_id, r.room_id, r.device_id, r.ws_url
  FROM public.legacy_tour_robots r
  WHERE r.ws_url IS NOT NULL
    AND coalesce(current_setting('app.direct_legacy_sync', true), '') = 'on'
$$;
REVOKE ALL ON FUNCTION public.livecast_direct_legacy_urls() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.livecast_direct_legacy_urls() TO livecast_app;

INSERT INTO schema_migrations(version) VALUES ('032_direct_legacy_sync_guard');
