ALTER TABLE room_flow_audio
 DROP CONSTRAINT room_flow_audio_position_check,
 ADD CONSTRAINT room_flow_audio_position_check
 CHECK (position BETWEEN 0 AND CASE WHEN flow = 'stationary' THEN 99 ELSE 49 END);
INSERT INTO schema_migrations(version) VALUES('019_stationary_audio_pool');
