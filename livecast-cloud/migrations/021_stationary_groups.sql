CREATE TABLE room_stationary_groups (
 tenant_id uuid NOT NULL, room_id uuid NOT NULL, id uuid NOT NULL,
 name text NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 80),
 body text NOT NULL DEFAULT '' CHECK(length(body)<=50000),
 position integer NOT NULL CHECK(position BETWEEN 0 AND 29),
 PRIMARY KEY(tenant_id,room_id,id),
 UNIQUE(tenant_id,room_id,position) DEFERRABLE INITIALLY DEFERRED,
 UNIQUE(tenant_id,room_id,name) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(tenant_id,room_id) REFERENCES rooms(tenant_id,id) ON DELETE CASCADE
);
-- Reuse the room UUID for the first group, including rooms with no saved program.
INSERT INTO room_stationary_groups(tenant_id,room_id,id,name,body,position)
 SELECT r.tenant_id,r.id,r.id,'定点1',coalesce(p.stationary_text,''),0
 FROM rooms r LEFT JOIN room_programs p ON p.tenant_id=r.tenant_id AND p.room_id=r.id;
-- Flush deferred uniqueness checks before subsequent DDL in the same migration.
SET CONSTRAINTS ALL IMMEDIATE;
ALTER TABLE room_programs ADD COLUMN active_stationary_group_id uuid,
 ADD FOREIGN KEY(tenant_id,room_id,active_stationary_group_id)
 REFERENCES room_stationary_groups(tenant_id,room_id,id);
UPDATE room_programs SET active_stationary_group_id=room_id;
ALTER TABLE audio_assets ADD COLUMN stationary_group_id uuid,
 ADD FOREIGN KEY(tenant_id,stationary_room_id,stationary_group_id)
 REFERENCES room_stationary_groups(tenant_id,room_id,id);
UPDATE audio_assets SET stationary_group_id=stationary_room_id WHERE stationary_tts_key IS NOT NULL;
ALTER TABLE audio_assets ADD CHECK ((stationary_group_id IS NULL) = (stationary_tts_key IS NULL));

ALTER TABLE room_stationary_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE room_stationary_groups FORCE ROW LEVEL SECURITY;
CREATE POLICY room_stationary_groups_tenant ON room_stationary_groups TO livecast_app
 USING(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid)
 WITH CHECK(tenant_id=nullif(current_setting('app.tenant_id',true),'')::uuid);
REVOKE ALL ON room_stationary_groups FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE ON room_stationary_groups TO livecast_app;

CREATE FUNCTION initialize_stationary_group() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO room_stationary_groups(tenant_id,room_id,id,name,position)
 VALUES(NEW.tenant_id,NEW.id,NEW.id,'定点1',0);
 RETURN NEW;
END $$;
CREATE TRIGGER rooms_initialize_stationary_group AFTER INSERT ON rooms
 FOR EACH ROW EXECUTE FUNCTION initialize_stationary_group();

CREATE FUNCTION default_active_stationary_group() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 NEW.active_stationary_group_id := coalesce(NEW.active_stationary_group_id,NEW.room_id);
 RETURN NEW;
END $$;
CREATE TRIGGER room_programs_default_stationary_group BEFORE INSERT ON room_programs
 FOR EACH ROW EXECUTE FUNCTION default_active_stationary_group();
ALTER TABLE room_programs ALTER COLUMN active_stationary_group_id SET NOT NULL;

-- AFTER fires on the effective operation of an upsert, including legacy writes.
CREATE FUNCTION sync_active_stationary_text() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE room_stationary_groups SET body=NEW.stationary_text
 WHERE tenant_id=NEW.tenant_id AND room_id=NEW.room_id AND id=NEW.active_stationary_group_id
 AND body IS DISTINCT FROM NEW.stationary_text;
 RETURN NEW;
END $$;
CREATE TRIGGER room_programs_sync_stationary_group
 AFTER INSERT OR UPDATE OF active_stationary_group_id,stationary_text ON room_programs
 FOR EACH ROW EXECUTE FUNCTION sync_active_stationary_text();

CREATE FUNCTION default_stationary_audio_group() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 SELECT coalesce((SELECT active_stationary_group_id FROM room_programs
  WHERE tenant_id=NEW.tenant_id AND room_id=NEW.stationary_room_id),NEW.stationary_room_id)
 INTO NEW.stationary_group_id;
 RETURN NEW;
END $$;
CREATE TRIGGER audio_assets_default_stationary_group BEFORE INSERT ON audio_assets
 FOR EACH ROW WHEN (NEW.stationary_tts_key IS NOT NULL AND NEW.stationary_group_id IS NULL)
 EXECUTE FUNCTION default_stationary_audio_group();
INSERT INTO schema_migrations(version) VALUES('021_stationary_groups');
