-- Raise the audio library per-file ceiling to 50 MiB. The previous check came
-- from 018 and allowed 5 MiB for uploads and 8 MiB for generated narration;
-- both are now 52428800 bytes to match the application-level upload limit.
ALTER TABLE audio_assets DROP CONSTRAINT IF EXISTS audio_assets_bytes_check;
ALTER TABLE audio_assets ADD CONSTRAINT audio_assets_bytes_check
  CHECK (octet_length(bytes) BETWEEN 1 AND 52428800);
INSERT INTO schema_migrations(version) VALUES ('033_audio_library_quota');
