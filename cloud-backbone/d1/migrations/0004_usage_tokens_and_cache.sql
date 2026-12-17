-- Keyleaf Cloud Backbone — Cloudflare D1 (SQLite) Migration 0004
-- Incremental migration for prompt-cache & thinking-token accounting, per-user/global usage analytics,
-- and tenant-isolated server synthesis response caching.
-- Note: Cloudflare D1 wraps migrations in a transaction automatically; do not include BEGIN/COMMIT.

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
-- 1. Extend usage_events with prompt-cache, thinking-token, savings & cache status columns
-- ---------------------------------------------------------------------------
ALTER TABLE usage_events ADD COLUMN cached_input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cached_input_tokens >= 0);
ALTER TABLE usage_events ADD COLUMN thought_tokens INTEGER NOT NULL DEFAULT 0 CHECK (thought_tokens >= 0);
ALTER TABLE usage_events ADD COLUMN tokens_saved INTEGER NOT NULL DEFAULT 0 CHECK (tokens_saved >= 0);
ALTER TABLE usage_events ADD COLUMN gross_cost_usd REAL NOT NULL DEFAULT 0 CHECK (gross_cost_usd >= 0);
ALTER TABLE usage_events ADD COLUMN cost_saved_usd REAL NOT NULL DEFAULT 0 CHECK (cost_saved_usd >= 0);
ALTER TABLE usage_events ADD COLUMN cache_status TEXT NOT NULL DEFAULT 'miss' CHECK (cache_status IN ('miss', 'prompt_hit', 'server_hit'));
ALTER TABLE usage_events ADD COLUMN cache_key TEXT CHECK (cache_key IS NULL OR length(cache_key) = 64);

CREATE INDEX IF NOT EXISTS idx_usage_events_action_created ON usage_events (action, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_server_error_logs_user_created ON server_error_logs (user_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 2. Extend users with monthly cached-token counter
-- ---------------------------------------------------------------------------
ALTER TABLE users ADD COLUMN monthly_cached_tokens_used INTEGER NOT NULL DEFAULT 0 CHECK (monthly_cached_tokens_used >= 0);

-- ---------------------------------------------------------------------------
-- 3. Tenant-isolated server synthesis response cache (text-only ask/polish/rebuild)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS synthesis_cache (
  user_id TEXT NOT NULL,
  cache_key TEXT NOT NULL CHECK (length(cache_key) = 64),
  lecture_id TEXT NOT NULL CHECK (length(lecture_id) BETWEEN 1 AND 128),
  action TEXT NOT NULL CHECK (action IN ('ask', 'polish', 'rebuild')),
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  response_json TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  thought_tokens INTEGER NOT NULL DEFAULT 0 CHECK (thought_tokens >= 0),
  estimated_cost_usd REAL NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
  hit_count INTEGER NOT NULL DEFAULT 0 CHECK (hit_count >= 0),
  last_hit_at INTEGER CHECK (last_hit_at IS NULL OR last_hit_at >= 0),
  expires_at INTEGER NOT NULL CHECK (expires_at >= 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  PRIMARY KEY (user_id, cache_key),
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_synthesis_cache_expires ON synthesis_cache (expires_at);
CREATE INDEX IF NOT EXISTS idx_synthesis_cache_user_expires ON synthesis_cache (user_id, expires_at);

-- ---------------------------------------------------------------------------
-- 4. Backfill response cache defaults inside system_config.features_json
-- ---------------------------------------------------------------------------
INSERT OR IGNORE INTO system_config (id, updated_at)
VALUES (1, 1765450000000);

UPDATE system_config
SET features_json = json_set(features_json, '$.responseCacheEnabled', json('true'))
WHERE id = 1 AND json_type(features_json, '$.responseCacheEnabled') IS NULL;

UPDATE system_config
SET features_json = json_set(features_json, '$.responseCacheTtlSec', 3600)
WHERE id = 1 AND json_type(features_json, '$.responseCacheTtlSec') IS NULL;
