-- Keyleaf Cloud Backbone — Cloudflare D1 (SQLite) Migration 0003
-- Incremental migration for Plug-and-Play Social OAuth (Google, Facebook, GitHub)
-- and single-use short-lived OAuth exchange codes (so tokens never appear in URLs).
-- Note: Cloudflare D1 wraps migrations in a transaction automatically; do not include BEGIN/COMMIT.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS oauth_identities (
  provider TEXT NOT NULL CHECK (provider IN ('google', 'facebook', 'github')),
  provider_user_id TEXT NOT NULL CHECK (length(provider_user_id) BETWEEN 1 AND 255),
  user_id TEXT NOT NULL,
  provider_email TEXT CHECK (provider_email IS NULL OR length(provider_email) <= 320),
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  PRIMARY KEY (provider, provider_user_id),
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_oauth_identities_user ON oauth_identities (user_id);

CREATE TABLE IF NOT EXISTS oauth_exchange_codes (
  code_hash TEXT PRIMARY KEY NOT NULL CHECK (length(code_hash) = 64),
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at >= 0),
  used_at INTEGER CHECK (used_at IS NULL OR used_at >= 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_oauth_exchange_codes_expires ON oauth_exchange_codes (expires_at);
