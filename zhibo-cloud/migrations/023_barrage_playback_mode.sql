ALTER TABLE room_programs
  ADD COLUMN barrage_playback_mode text NOT NULL DEFAULT 'sequential'
  CHECK (barrage_playback_mode IN ('sequential', 'interrupt'));
INSERT INTO schema_migrations(version) VALUES('023_barrage_playback_mode');
