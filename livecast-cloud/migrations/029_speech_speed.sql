-- Speaking speed for this room's synthesized speech, as a percentage of the
-- voice's own pace. It lives on the room program so the value is part of the
-- per-round fingerprint: changing it invalidates the running plan and the next
-- round is synthesized at the new speed.
ALTER TABLE room_programs ADD COLUMN speech_speed integer NOT NULL DEFAULT 100
  CHECK (speech_speed BETWEEN 80 AND 120);
INSERT INTO schema_migrations(version) VALUES ('029_speech_speed');
