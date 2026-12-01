-- Sentence boundaries were only held in memory, so an uploaded MP3 could never be
-- interrupted at a sentence boundary and an archived round lost its cues on restart.
-- Store the measured boundaries with the asset.
ALTER TABLE audio_assets ADD COLUMN sentence_end_ms jsonb;

COMMENT ON COLUMN audio_assets.sentence_end_ms IS
  'Measured sentence boundaries in milliseconds; empty or null means the asset cannot be interrupted.';

INSERT INTO schema_migrations(version) VALUES ('027_asset_sentence_cues');
