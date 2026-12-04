-- Two independently configured speech scenes. Barrage stays a room-level feature.
-- Existing mode, points, transit profiles, map/path/goal data and knowledge text are untouched.
CREATE TABLE room_flow_routes (
 tenant_id uuid NOT NULL, room_id uuid NOT NULL,
 flow text NOT NULL, scene text NOT NULL,
 route text NOT NULL DEFAULT 'tts' CHECK(route IN ('tts','mp3')),
 playback_mode text NOT NULL DEFAULT 'repeat-one' CHECK(playback_mode IN ('repeat-one','shuffle')),
 PRIMARY KEY(tenant_id,room_id,flow,scene),
 CHECK((flow='stationary' AND scene='speech') OR (flow='tour' AND scene='transit')),
 FOREIGN KEY(tenant_id,room_id) REFERENCES rooms(tenant_id,id) ON DELETE CASCADE
);
-- A room has its own authorized audio library; existing tenant assets remain intact.
CREATE TABLE room_audio_assets (
 tenant_id uuid NOT NULL, room_id uuid NOT NULL, asset_id uuid NOT NULL,
 PRIMARY KEY(tenant_id,room_id,asset_id), UNIQUE(tenant_id,asset_id),
 FOREIGN KEY(tenant_id,room_id) REFERENCES rooms(tenant_id,id) ON DELETE CASCADE,
 FOREIGN KEY(tenant_id,asset_id) REFERENCES audio_assets(tenant_id,id) ON DELETE CASCADE
);
CREATE TABLE room_flow_audio (
 tenant_id uuid NOT NULL, room_id uuid NOT NULL, flow text NOT NULL, scene text NOT NULL,
 asset_id uuid NOT NULL, position integer NOT NULL CHECK(position BETWEEN 0 AND 49),
 PRIMARY KEY(tenant_id,room_id,flow,scene,asset_id),
 UNIQUE(tenant_id,room_id,flow,scene,position),
 FOREIGN KEY(tenant_id,room_id,flow,scene) REFERENCES room_flow_routes(tenant_id,room_id,flow,scene) ON DELETE CASCADE,
 FOREIGN KEY(tenant_id,room_id,asset_id) REFERENCES room_audio_assets(tenant_id,room_id,asset_id)
);
CREATE INDEX room_flow_audio_asset_idx ON room_flow_audio(tenant_id,asset_id);
CREATE TABLE room_barrage_documents (
 tenant_id uuid NOT NULL, room_id uuid NOT NULL, id uuid NOT NULL,
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 160),
 mime text NOT NULL CHECK(mime IN ('text/plain','application/vnd.openxmlformats-officedocument.wordprocessingml.document')),
 bytes bytea NOT NULL CHECK(octet_length(bytes) BETWEEN 1 AND 2097152),
 extracted_text text NOT NULL CHECK(length(extracted_text) BETWEEN 1 AND 50000),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,room_id), UNIQUE(tenant_id,room_id,id),
 FOREIGN KEY(tenant_id,room_id) REFERENCES rooms(tenant_id,id) ON DELETE CASCADE
);
-- A removed/replaced file never resurrects old text. Keep that text for migration history.
ALTER TABLE room_programs ADD COLUMN barrage_knowledge_source text NOT NULL DEFAULT 'legacy'
 CHECK(barrage_knowledge_source IN ('legacy','file','none'));
ALTER TABLE room_audio_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE room_audio_assets FORCE ROW LEVEL SECURITY;
CREATE POLICY room_audio_assets_tenant ON room_audio_assets TO livecast_app
 USING(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
 WITH CHECK(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
ALTER TABLE room_flow_routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE room_flow_routes FORCE ROW LEVEL SECURITY;
ALTER TABLE room_flow_audio ENABLE ROW LEVEL SECURITY;
ALTER TABLE room_flow_audio FORCE ROW LEVEL SECURITY;
ALTER TABLE room_barrage_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE room_barrage_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY room_flow_routes_tenant ON room_flow_routes TO livecast_app
 USING(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
 WITH CHECK(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY room_flow_audio_tenant ON room_flow_audio TO livecast_app
 USING(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
 WITH CHECK(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
CREATE POLICY room_barrage_documents_tenant ON room_barrage_documents TO livecast_app
 USING(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
 WITH CHECK(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
REVOKE ALL ON room_audio_assets,room_flow_routes,room_flow_audio,room_barrage_documents FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON room_audio_assets,room_flow_routes,room_flow_audio,room_barrage_documents TO livecast_app;
INSERT INTO schema_migrations(version) VALUES('013_room_flows');
