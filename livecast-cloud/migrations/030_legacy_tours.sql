-- Legacy robot tours have their own model; the stationary points table is not reused.
ALTER TABLE issued_robot_devices
  ADD CONSTRAINT issued_robot_devices_tenant_device_key UNIQUE (tenant_id, device_id);
ALTER TABLE robot_room_bindings
  ADD CONSTRAINT robot_room_bindings_tenant_room_device_key UNIQUE (tenant_id, room_id, device_id);

ALTER TABLE room_programs
  ADD COLUMN tour_transit_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN tour_transit_text text NOT NULL DEFAULT '' CHECK (length(tour_transit_text) <= 4000);

CREATE TABLE legacy_tour_robots (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  room_id uuid NOT NULL,
  device_id text NOT NULL CHECK (device_id ~ '^[0-9A-F]{12}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, room_id, id),
  UNIQUE (tenant_id, room_id, device_id),
  FOREIGN KEY (tenant_id, device_id)
    REFERENCES issued_robot_devices(tenant_id, device_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, room_id, device_id)
    REFERENCES robot_room_bindings(tenant_id, room_id, device_id) ON DELETE CASCADE
);
CREATE INDEX legacy_tour_robots_room_idx ON legacy_tour_robots(tenant_id, room_id);

CREATE TABLE legacy_tour_points (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  room_id uuid NOT NULL,
  robot_id uuid NOT NULL,
  map_name text NOT NULL CHECK (map_name = btrim(map_name) AND length(map_name) BETWEEN 1 AND 120),
  path_name text NOT NULL CHECK (path_name = btrim(path_name) AND length(path_name) BETWEEN 1 AND 120),
  goal_id text NOT NULL CHECK (goal_id = btrim(goal_id) AND length(goal_id) BETWEEN 1 AND 80),
  goal_object text NOT NULL DEFAULT '' CHECK (length(goal_object) <= 120),
  name text NOT NULL CHECK (name = btrim(name) AND length(name) BETWEEN 1 AND 80),
  body text NOT NULL DEFAULT '' CHECK (length(body) <= 50000),
  play_mode text NOT NULL DEFAULT 'tts' CHECK (play_mode IN ('tts', 'mp3')),
  verified boolean NOT NULL DEFAULT false,
  verified_at timestamptz,
  verified_by uuid REFERENCES users(id) ON DELETE RESTRICT,
  source_hash text CHECK (source_hash IS NULL OR source_hash ~ '^[0-9a-f]{64}$'),
  source_path text CHECK (source_path IS NULL OR length(source_path) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, room_id, robot_id, id),
  UNIQUE (tenant_id, room_id, robot_id, map_name, path_name, goal_id, goal_object),
  CHECK (verified = (verified_at IS NOT NULL AND verified_by IS NOT NULL)),
  FOREIGN KEY (tenant_id, room_id, robot_id)
    REFERENCES legacy_tour_robots(tenant_id, room_id, id) ON DELETE CASCADE
);
CREATE INDEX legacy_tour_points_robot_idx ON legacy_tour_points(tenant_id, room_id, robot_id, id);

CREATE TABLE legacy_tour_point_audio (
  tenant_id uuid NOT NULL,
  room_id uuid NOT NULL,
  robot_id uuid NOT NULL,
  point_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  position integer NOT NULL CHECK (position BETWEEN 0 AND 19),
  PRIMARY KEY (tenant_id, room_id, robot_id, point_id, asset_id),
  UNIQUE (tenant_id, room_id, robot_id, point_id, position),
  FOREIGN KEY (tenant_id, room_id, robot_id, point_id)
    REFERENCES legacy_tour_points(tenant_id, room_id, robot_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, room_id, asset_id)
    REFERENCES room_audio_assets(tenant_id, room_id, asset_id) ON DELETE CASCADE
);
CREATE INDEX legacy_tour_point_audio_asset_idx ON legacy_tour_point_audio(tenant_id, room_id, asset_id);

CREATE TABLE legacy_tour_routes (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  room_id uuid NOT NULL,
  robot_id uuid NOT NULL,
  name text NOT NULL CHECK (name = btrim(name) AND length(name) BETWEEN 1 AND 80),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  version integer NOT NULL DEFAULT 0 CHECK (version BETWEEN 0 AND 1000000000),
  repeat_count integer NOT NULL DEFAULT 1 CHECK (repeat_count BETWEEN 1 AND 100),
  source_hash text CHECK (source_hash IS NULL OR source_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, room_id, robot_id, id),
  FOREIGN KEY (tenant_id, room_id, robot_id)
    REFERENCES legacy_tour_robots(tenant_id, room_id, id) ON DELETE CASCADE
);
CREATE INDEX legacy_tour_routes_robot_idx ON legacy_tour_routes(tenant_id, room_id, robot_id, id);

CREATE TABLE legacy_tour_route_items (
  tenant_id uuid NOT NULL,
  room_id uuid NOT NULL,
  robot_id uuid NOT NULL,
  route_id uuid NOT NULL,
  point_id uuid NOT NULL,
  position integer NOT NULL CHECK (position BETWEEN 0 AND 99),
  PRIMARY KEY (tenant_id, room_id, robot_id, route_id, position),
  FOREIGN KEY (tenant_id, room_id, robot_id, route_id)
    REFERENCES legacy_tour_routes(tenant_id, room_id, robot_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, room_id, robot_id, point_id)
    REFERENCES legacy_tour_points(tenant_id, room_id, robot_id, id) ON DELETE RESTRICT
);
CREATE INDEX legacy_tour_route_items_point_idx
  ON legacy_tour_route_items(tenant_id, room_id, robot_id, point_id);

-- Runs are safety/audit records only. No startup process reads them to resume playback.
CREATE TABLE legacy_tour_runs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  room_id uuid NOT NULL,
  robot_id uuid NOT NULL,
  route_id uuid NOT NULL,
  route_version integer NOT NULL CHECK (route_version BETWEEN 1 AND 1000000000),
  state text NOT NULL CHECK (state IN ('running', 'paused', 'unknown', 'stopped', 'completed', 'failed')),
  phase text NOT NULL DEFAULT 'waiting_ready' CHECK (phase IN ('waiting_ready', 'navigating', 'speaking', 'paused', 'unknown', 'stopped', 'completed', 'failed')),
  current_point_id uuid,
  completion_basis text CHECK (completion_basis IS NULL OR completion_basis IN ('device', 'estimated')),
  last_error text NOT NULL DEFAULT '' CHECK (length(last_error) <= 500),
  started_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  started_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  UNIQUE (tenant_id, room_id, robot_id, route_id, id),
  CHECK ((state IN ('stopped', 'completed', 'failed')) = (ended_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, room_id, robot_id, route_id)
    REFERENCES legacy_tour_routes(tenant_id, room_id, robot_id, id) ON DELETE RESTRICT
);
CREATE INDEX legacy_tour_active_runs_idx
  ON legacy_tour_runs(tenant_id, room_id, updated_at DESC)
  WHERE state IN ('running', 'paused', 'unknown');
CREATE UNIQUE INDEX legacy_tour_one_active_run_per_robot
  ON legacy_tour_runs(tenant_id, robot_id)
  WHERE state IN ('running', 'paused', 'unknown');

-- A process restart never resumes motion. This narrow maintenance function only
-- fences runs left active by a previous process; it returns no tenant data.
CREATE FUNCTION public.legacy_tour_mark_interrupted_runs()
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  UPDATE public.legacy_tour_runs
  SET state='unknown',phase='unknown',last_error='RUNTIME_RESTARTED',updated_at=now()
  WHERE state IN ('running','paused')
$$;
REVOKE ALL ON FUNCTION public.legacy_tour_mark_interrupted_runs() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.legacy_tour_mark_interrupted_runs() TO livecast_app;

CREATE TABLE legacy_tour_run_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  room_id uuid NOT NULL,
  robot_id uuid NOT NULL,
  route_id uuid NOT NULL,
  run_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('start', 'pause', 'resume', 'stop', 'skip')),
  actor_user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, room_id, robot_id, route_id, run_id)
    REFERENCES legacy_tour_runs(tenant_id, room_id, robot_id, route_id, id) ON DELETE RESTRICT
);
CREATE INDEX legacy_tour_run_events_run_idx
  ON legacy_tour_run_events(tenant_id, room_id, run_id, created_at, id);

ALTER TABLE legacy_tour_robots ENABLE ROW LEVEL SECURITY;
ALTER TABLE legacy_tour_robots FORCE ROW LEVEL SECURITY;
ALTER TABLE legacy_tour_points ENABLE ROW LEVEL SECURITY;
ALTER TABLE legacy_tour_points FORCE ROW LEVEL SECURITY;
ALTER TABLE legacy_tour_point_audio ENABLE ROW LEVEL SECURITY;
ALTER TABLE legacy_tour_point_audio FORCE ROW LEVEL SECURITY;
ALTER TABLE legacy_tour_routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE legacy_tour_routes FORCE ROW LEVEL SECURITY;
ALTER TABLE legacy_tour_route_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE legacy_tour_route_items FORCE ROW LEVEL SECURITY;
ALTER TABLE legacy_tour_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE legacy_tour_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE legacy_tour_run_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE legacy_tour_run_events FORCE ROW LEVEL SECURITY;

CREATE POLICY legacy_tour_robots_tenant ON legacy_tour_robots FOR ALL TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY legacy_tour_points_tenant ON legacy_tour_points FOR ALL TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY legacy_tour_point_audio_tenant ON legacy_tour_point_audio FOR ALL TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY legacy_tour_routes_tenant ON legacy_tour_routes FOR ALL TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY legacy_tour_route_items_tenant ON legacy_tour_route_items FOR ALL TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY legacy_tour_runs_tenant ON legacy_tour_runs FOR ALL TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY legacy_tour_run_events_tenant ON legacy_tour_run_events FOR ALL TO livecast_app
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

REVOKE ALL ON legacy_tour_robots, legacy_tour_points, legacy_tour_point_audio,
  legacy_tour_routes, legacy_tour_route_items, legacy_tour_runs, legacy_tour_run_events
  FROM PUBLIC, livecast_app;
GRANT SELECT, INSERT ON legacy_tour_robots TO livecast_app;
GRANT SELECT, INSERT, UPDATE ON legacy_tour_points TO livecast_app;
GRANT SELECT, INSERT, DELETE ON legacy_tour_point_audio TO livecast_app;
GRANT SELECT, INSERT, UPDATE ON legacy_tour_routes TO livecast_app;
GRANT SELECT, INSERT, DELETE ON legacy_tour_route_items TO livecast_app;
GRANT SELECT, INSERT, UPDATE ON legacy_tour_runs TO livecast_app;
GRANT SELECT, INSERT ON legacy_tour_run_events TO livecast_app;

INSERT INTO schema_migrations(version) VALUES ('030_legacy_tours');
