-- Keyleaf Cloud Backbone — Cloudflare D1 (SQLite) Migration 0002
-- Incremental migration for Multi-Gemini Key Pool, AES-256-GCM encrypted key storage, and rotation strategy.
-- Safe for existing live databases (IF NOT EXISTS + idempotent json_set on system_config.features_json).
-- Note: Cloudflare D1 wraps migrations in a transaction automatically; do not include BEGIN/COMMIT.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS provider_api_keys (
  id TEXT PRIMARY KEY NOT NULL,
  provider TEXT NOT NULL DEFAULT 'gemini' CHECK (provider IN ('gemini')),
  label TEXT NOT NULL DEFAULT '' CHECK (length(label) <= 120),
  masked_hint TEXT NOT NULL CHECK (length(masked_hint) BETWEEN 1 AND 32),
  key_fingerprint TEXT NOT NULL UNIQUE CHECK (length(key_fingerprint) = 64),
  encrypted_secret TEXT NOT NULL CHECK (encrypted_secret LIKE 'v1:%'),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  weight INTEGER NOT NULL DEFAULT 1 CHECK (weight >= 1 AND weight <= 10),
  status TEXT NOT NULL DEFAULT 'healthy' CHECK (status IN ('healthy', 'cooldown', 'invalid', 'disabled')),
  cooldown_until INTEGER CHECK (cooldown_until IS NULL OR cooldown_until >= 0),
  consecutive_errors INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_errors >= 0),
  last_error_code TEXT CHECK (last_error_code IS NULL OR length(last_error_code) <= 64),
  last_used_at INTEGER CHECK (last_used_at IS NULL OR last_used_at >= 0),
  last_latency_ms INTEGER CHECK (last_latency_ms IS NULL OR last_latency_ms >= 0),
  ewma_latency_ms REAL CHECK (ewma_latency_ms IS NULL OR ewma_latency_ms >= 0),
  total_requests INTEGER NOT NULL DEFAULT 0 CHECK (total_requests >= 0),
  total_errors INTEGER NOT NULL DEFAULT 0 CHECK (total_errors >= 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
);

CREATE INDEX IF NOT EXISTS idx_provider_api_keys_provider_enabled
  ON provider_api_keys (provider, enabled, status);

CREATE INDEX IF NOT EXISTS idx_provider_api_keys_created
  ON provider_api_keys (created_at DESC);

INSERT OR IGNORE INTO system_config (id, updated_at)
VALUES (1, 1765450000000);

UPDATE system_config
SET features_json = json_set(
  features_json,
  '$.keyPoolStrategy',
  COALESCE(json_extract(features_json, '$.keyPoolStrategy'), 'smart')
)
WHERE id = 1;
