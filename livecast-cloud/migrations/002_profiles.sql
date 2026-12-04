ALTER TABLE speech_profiles ADD COLUMN fallback_provider text NOT NULL DEFAULT 'deepseek'
  CHECK (fallback_provider IN ('none','doubao','deepseek','qwen'));
ALTER TABLE speech_profiles ADD COLUMN fallback_model text NOT NULL DEFAULT '' CHECK (length(fallback_model) <= 120);
ALTER TABLE speech_profiles ADD COLUMN deepseek_platform text NOT NULL DEFAULT 'official'
  CHECK (deepseek_platform IN ('official','ark'));
GRANT SELECT ON schema_migrations TO livecast_app;
INSERT INTO schema_migrations(version) VALUES ('002_profiles');
