-- An unconfirmed arrival is a decision point, not a failure. The run stays
-- active so a person can retry, play in place, skip, or stop it.
ALTER TABLE legacy_tour_runs DROP CONSTRAINT IF EXISTS legacy_tour_runs_phase_check;

ALTER TABLE legacy_tour_runs ADD CONSTRAINT legacy_tour_runs_phase_check
  CHECK (phase IN ('waiting_ready', 'navigating', 'speaking', 'paused', 'unknown',
    'needs_decision', 'stopped', 'completed', 'failed'));

-- A held run is cross-room information: only a platform admin sees all of them,
-- and only as a pointer to the room that needs attention.
CREATE OR REPLACE FUNCTION public.livecast_admin_attention(p_user_id uuid)
RETURNS TABLE(tenant_id uuid, tenant_name text, room_id uuid, room_name text,
  route_id uuid, run_id uuid, since timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT r.tenant_id, t.name, r.room_id, rm.name, r.route_id, r.id, r.updated_at
  FROM public.legacy_tour_runs r
  JOIN public.tenants t ON t.id = r.tenant_id
  JOIN public.rooms rm ON rm.tenant_id = r.tenant_id AND rm.id = r.room_id
  WHERE r.phase = 'needs_decision' AND r.state IN ('running','paused','unknown')
    AND public.livecast_platform_admin_check(p_user_id, false)
  ORDER BY r.updated_at DESC
  LIMIT 20
$$;
GRANT EXECUTE ON FUNCTION public.livecast_admin_attention(uuid) TO livecast_app;
