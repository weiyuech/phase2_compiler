ALTER TABLE room_programs
  DROP CONSTRAINT room_programs_barrage_interval_minutes_check,
  ADD CONSTRAINT room_programs_barrage_interval_minutes_check
    CHECK (barrage_interval_minutes BETWEEN 0 AND 60);
INSERT INTO schema_migrations(version) VALUES('026_barrage_immediate');
