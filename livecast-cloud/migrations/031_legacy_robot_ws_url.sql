-- Operator-configured direct WS endpoint for an old robot. The URL is private
-- tenant/room data and never appears in customer-facing responses.
ALTER TABLE legacy_tour_robots
  ADD COLUMN ws_url text CHECK (ws_url IS NULL OR (
    length(ws_url) BETWEEN 1 AND 2048 AND ws_url ~* '^wss?://' AND ws_url !~ '@'
  ));

GRANT UPDATE(ws_url) ON legacy_tour_robots TO livecast_app;

CREATE FUNCTION public.livecast_direct_legacy_urls()
RETURNS TABLE(tenant_id uuid, room_id uuid, device_id text, ws_url text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT r.tenant_id, r.room_id, r.device_id, r.ws_url
  FROM public.legacy_tour_robots r
  WHERE r.ws_url IS NOT NULL
$$;
REVOKE ALL ON FUNCTION public.livecast_direct_legacy_urls() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.livecast_direct_legacy_urls() TO livecast_app;

INSERT INTO schema_migrations(version) VALUES ('031_legacy_robot_ws_url');
