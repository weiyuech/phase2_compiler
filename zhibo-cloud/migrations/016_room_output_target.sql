ALTER TABLE rooms ADD COLUMN output_target text NOT NULL DEFAULT 'robot'
  CHECK (output_target IN ('robot','browser'));
INSERT INTO schema_migrations(version) VALUES ('016_room_output_target');
