ALTER TABLE room_programs
  ADD COLUMN barrage_interval_minutes integer NOT NULL DEFAULT 3 CHECK (barrage_interval_minutes BETWEEN 1 AND 60),
  ADD COLUMN barrage_reply_limit integer NOT NULL DEFAULT 3 CHECK (barrage_reply_limit BETWEEN 1 AND 10),
  ADD COLUMN barrage_honor_above integer CHECK (barrage_honor_above BETWEEN 0 AND 100),
  ADD COLUMN barrage_fan_above integer CHECK (barrage_fan_above BETWEEN 0 AND 100);
INSERT INTO schema_migrations(version) VALUES('020_barrage_reply_rules');
