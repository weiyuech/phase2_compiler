ALTER TABLE audio_assets
 ADD COLUMN stationary_tts_key text CHECK (stationary_tts_key ~ '^[0-9a-f]{64}$'),
 ADD COLUMN stationary_room_id uuid,
 ADD CHECK ((stationary_room_id IS NULL) = (stationary_tts_key IS NULL)),
 ADD FOREIGN KEY (tenant_id,stationary_room_id) REFERENCES rooms(tenant_id,id) ON DELETE CASCADE,
 DROP CONSTRAINT audio_assets_duration_ms_check,
 DROP CONSTRAINT audio_assets_bytes_check,
 ADD CHECK (duration_ms BETWEEN 1 AND CASE WHEN stationary_tts_key IS NULL THEN 60000 ELSE 600000 END),
 ADD CHECK (octet_length(bytes) BETWEEN 1 AND CASE WHEN stationary_tts_key IS NULL THEN 5242880 ELSE 8388608 END);
CREATE UNIQUE INDEX audio_assets_stationary_key_idx ON audio_assets(tenant_id,stationary_tts_key)
 WHERE stationary_tts_key IS NOT NULL;
INSERT INTO schema_migrations(version) VALUES('018_stationary_tts_assets');
