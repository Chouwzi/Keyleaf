-- Keyleaf Cloud Backbone — Cloudflare D1 (SQLite) Migration 0001
-- Mirrors Supabase migrations 0001 + 0002 + 0003 for Cloudflare Workers + D1 live deployment.
-- Note: Cloudflare D1 wraps migrations in a transaction automatically; do not include BEGIN/COMMIT.

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
-- 1. Users (Auth credentials, RBAC role, status, and monthly quotas)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL DEFAULT '',
  password_hash TEXT,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  suspended_reason TEXT,
  access_mode TEXT NOT NULL DEFAULT 'hosted' CHECK (access_mode IN ('hosted', 'byok', 'hybrid')),
  monthly_request_limit INTEGER NOT NULL DEFAULT 2000 CHECK (monthly_request_limit >= 0),
  monthly_token_limit INTEGER NOT NULL DEFAULT 5000000 CHECK (monthly_token_limit >= 0),
  r2_storage_limit_bytes INTEGER NOT NULL DEFAULT 1073741824 CHECK (r2_storage_limit_bytes >= 0),
  monthly_requests_used INTEGER NOT NULL DEFAULT 0 CHECK (monthly_requests_used >= 0),
  monthly_tokens_used INTEGER NOT NULL DEFAULT 0 CHECK (monthly_tokens_used >= 0),
  quota_reset_at INTEGER NOT NULL DEFAULT 0 CHECK (quota_reset_at >= 0),
  last_active_at INTEGER,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
);

CREATE INDEX IF NOT EXISTS idx_users_role_status ON users (role, status);
CREATE INDEX IF NOT EXISTS idx_users_created_at ON users (created_at DESC);

-- ---------------------------------------------------------------------------
-- 2. Courses (Tenant-scoped)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS courses (
  id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(trim(title)) >= 1 AND length(title) <= 200),
  color_hex TEXT NOT NULL DEFAULT '#2563EB',
  glossary_hint TEXT NOT NULL DEFAULT '' CHECK (length(glossary_hint) <= 4000),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  deleted_at INTEGER CHECK (deleted_at IS NULL OR deleted_at >= 0),
  PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS idx_courses_user_updated ON courses (user_id, updated_at DESC);

-- ---------------------------------------------------------------------------
-- 3. Lectures (Tenant-scoped with composite FK to courses)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS lectures (
  id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  course_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(trim(title)) >= 1 AND length(title) <= 300),
  started_at INTEGER NOT NULL CHECK (started_at >= 0),
  ended_at INTEGER CHECK (ended_at IS NULL OR ended_at >= started_at),
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  audio_path TEXT NOT NULL DEFAULT '' CHECK (length(audio_path) <= 512),
  status TEXT NOT NULL DEFAULT 'RECORDING' CHECK (status IN ('RECORDING', 'PAUSED', 'COMPLETED')),
  rebalance_epoch INTEGER NOT NULL DEFAULT 0 CHECK (rebalance_epoch >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  deleted_at INTEGER CHECK (deleted_at IS NULL OR deleted_at >= 0),
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id, course_id) REFERENCES courses (user_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_lectures_user_course ON lectures (user_id, course_id, started_at DESC);

-- ---------------------------------------------------------------------------
-- 4. Note Blocks (Base-62 FractionalIndex sort_key COLLATE BINARY + user_locked CAS)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS note_blocks (
  id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  lecture_id TEXT NOT NULL,
  sort_key TEXT NOT NULL COLLATE BINARY CHECK (length(sort_key) BETWEEN 1 AND 128),
  type TEXT NOT NULL CHECK (
    type IN ('h1', 'h2', 'h3', 'paragraph', 'bullet', 'numbered', 'callout', 'code', 'math', 'divider', 'audio_bookmark')
  ),
  content_md TEXT NOT NULL DEFAULT '',
  code_lang TEXT CHECK (code_lang IS NULL OR length(code_lang) <= 40),
  callout_kind TEXT CHECK (callout_kind IS NULL OR callout_kind IN ('definition', 'warning', 'exam_tip', 'note')),
  audio_start_ms INTEGER NOT NULL DEFAULT 0 CHECK (audio_start_ms >= 0),
  audio_end_ms INTEGER NOT NULL DEFAULT 0 CHECK (audio_end_ms >= audio_start_ms),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'stable', 'retracted', 'user_locked')),
  superseded_by TEXT CHECK (superseded_by IS NULL OR length(superseded_by) BETWEEN 1 AND 128),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id, lecture_id) REFERENCES lectures (user_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_note_blocks_lecture_order
  ON note_blocks (user_id, lecture_id, sort_key COLLATE BINARY, id COLLATE BINARY);

-- ---------------------------------------------------------------------------
-- 5. Sync Ops (Append-Only Op-Log with idempotent (user_id, client_op_id))
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sync_ops (
  server_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  client_op_id TEXT NOT NULL CHECK (length(client_op_id) BETWEEN 1 AND 160),
  lecture_id TEXT,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('course', 'lecture', 'note_block', 'studio_preferences', 'rebalance')),
  entity_id TEXT NOT NULL CHECK (length(entity_id) BETWEEN 1 AND 128),
  op_kind TEXT NOT NULL CHECK (
    op_kind IN (
      'upsert_course',
      'delete_course',
      'upsert_lecture',
      'delete_lecture',
      'insert_block',
      'update_block',
      'retract_block',
      'replace_block',
      'delete_block',
      'user_edit_block',
      'unlock_block',
      'update_preferences',
      'rebalance_lecture_keys'
    )
  ),
  actor TEXT NOT NULL CHECK (actor IN ('user', 'ai_synthesis', 'system_rebalance')),
  base_revision INTEGER CHECK (base_revision IS NULL OR base_revision >= 0),
  resulting_revision INTEGER CHECK (resulting_revision IS NULL OR resulting_revision >= 1),
  rebalance_epoch INTEGER CHECK (rebalance_epoch IS NULL OR rebalance_epoch >= 0),
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  UNIQUE (user_id, client_op_id)
);

CREATE INDEX IF NOT EXISTS idx_sync_ops_user_seq ON sync_ops (user_id, server_seq ASC);
CREATE INDEX IF NOT EXISTS idx_sync_ops_user_lecture_seq ON sync_ops (user_id, lecture_id, server_seq ASC);

-- ---------------------------------------------------------------------------
-- 6. Audio Objects (Tenant-Isolated R2 Audio Metadata)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audio_objects (
  user_id TEXT NOT NULL,
  lecture_id TEXT NOT NULL,
  r2_key TEXT NOT NULL UNIQUE,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 28 AND size_bytes <= 268435456),
  sha256_hex TEXT NOT NULL CHECK (length(sha256_hex) = 64),
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  PRIMARY KEY (user_id, lecture_id)
);

CREATE INDEX IF NOT EXISTS idx_audio_objects_created ON audio_objects (created_at DESC);

-- ---------------------------------------------------------------------------
-- 7. Studio Preferences (8 Non-Secret Settings Fields)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS studio_preferences (
  user_id TEXT PRIMARY KEY NOT NULL,
  summary_style TEXT NOT NULL DEFAULT 'auto' CHECK (summary_style IN ('auto', 'study', 'meeting', 'concise', 'custom')),
  custom_summary_prompt TEXT NOT NULL DEFAULT '' CHECK (length(custom_summary_prompt) <= 600),
  final_review_depth TEXT NOT NULL DEFAULT 'standard' CHECK (final_review_depth IN ('thorough', 'standard', 'off')),
  capture_pace TEXT NOT NULL DEFAULT 'balanced' CHECK (capture_pace IN ('balanced', 'fast')),
  mic_sensitivity INTEGER NOT NULL DEFAULT 50 CHECK (mic_sensitivity >= 0 AND mic_sensitivity <= 100),
  noise_suppression INTEGER NOT NULL DEFAULT 1 CHECK (noise_suppression IN (0, 1)),
  auto_record_meetings INTEGER NOT NULL DEFAULT 0 CHECK (auto_record_meetings IN (0, 1)),
  save_local_audio_backup INTEGER NOT NULL DEFAULT 1 CHECK (save_local_audio_backup IN (0, 1)),
  updated_at INTEGER NOT NULL DEFAULT 0 CHECK (updated_at >= 0)
);

-- ---------------------------------------------------------------------------
-- 8. AI Models Catalog (Issue #78)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ai_models (
  id TEXT PRIMARY KEY NOT NULL,
  display_name TEXT NOT NULL CHECK (length(trim(display_name)) BETWEEN 1 AND 120),
  provider TEXT NOT NULL CHECK (provider IN ('gemini', 'openai_transcriptions', 'openai_chat_input_audio')),
  tier TEXT NOT NULL DEFAULT 'fast' CHECK (tier IN ('fast', 'balanced', 'deep')),
  roles_json TEXT NOT NULL DEFAULT '["fast","deep"]',
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  supports_audio INTEGER NOT NULL DEFAULT 1 CHECK (supports_audio IN (0, 1)),
  supports_native_ogg INTEGER NOT NULL DEFAULT 1 CHECK (supports_native_ogg IN (0, 1)),
  supports_streaming INTEGER NOT NULL DEFAULT 1 CHECK (supports_streaming IN (0, 1)),
  priority INTEGER NOT NULL DEFAULT 100 CHECK (priority >= 0 AND priority <= 10000),
  max_context_tokens INTEGER NOT NULL DEFAULT 1048576 CHECK (max_context_tokens >= 1024),
  input_cost_per_1m_usd REAL NOT NULL DEFAULT 0 CHECK (input_cost_per_1m_usd >= 0),
  output_cost_per_1m_usd REAL NOT NULL DEFAULT 0 CHECK (output_cost_per_1m_usd >= 0),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 500),
  is_default_fast INTEGER NOT NULL DEFAULT 0 CHECK (is_default_fast IN (0, 1)),
  is_default_deep INTEGER NOT NULL DEFAULT 0 CHECK (is_default_deep IN (0, 1)),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
);

CREATE INDEX IF NOT EXISTS idx_ai_models_enabled_priority ON ai_models (enabled, priority ASC, id ASC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_models_single_default_fast ON ai_models (is_default_fast) WHERE is_default_fast = 1;
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_models_single_default_deep ON ai_models (is_default_deep) WHERE is_default_deep = 1;

-- ---------------------------------------------------------------------------
-- 9. Usage Events (Synthesis, Sync & Storage Metering)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  lecture_id TEXT,
  action TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'gemini',
  model_id TEXT NOT NULL DEFAULT 'gemini-flash-lite-latest',
  client_mode TEXT NOT NULL DEFAULT 'hosted' CHECK (client_mode IN ('hosted', 'byok')),
  status_code INTEGER NOT NULL DEFAULT 200 CHECK (status_code BETWEEN 100 AND 599),
  latency_ms INTEGER NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  estimated_cost_usd REAL NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
  audio_bytes INTEGER NOT NULL DEFAULT 0 CHECK (audio_bytes >= 0),
  error_code TEXT,
  created_at INTEGER NOT NULL CHECK (created_at >= 0)
);

CREATE INDEX IF NOT EXISTS idx_usage_events_created ON usage_events (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_events_user_created ON usage_events (user_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 10. System Config (Singleton Row id = 1)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS system_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cors_allowed_origins_json TEXT NOT NULL DEFAULT '["https://app.keyleaf.dev"]',
  allowed_upstream_hosts_json TEXT NOT NULL DEFAULT '["generativelanguage.googleapis.com","api.openai.com"]',
  rate_limits_json TEXT NOT NULL DEFAULT '{"synthesisPerMin":30,"synthesisPerDay":1000,"syncOpsPerMin":120,"audioUploadsPerHour":60,"authPerMin":20,"adminPerMin":120,"globalPerMin":600}',
  default_user_quotas_json TEXT NOT NULL DEFAULT '{"monthlyRequestLimit":2000,"monthlyTokenLimit":5000000,"r2StorageLimitBytes":1073741824}',
  upload_caps_json TEXT NOT NULL DEFAULT '{"maxAudioUploadBytes":52428800,"maxJsonBodyBytes":1048576,"maxSynthesisBodyBytes":8388608}',
  features_json TEXT NOT NULL DEFAULT '{"hostedSynthesisEnabled":true,"byokAllowed":true,"registrationEnabled":true,"maintenanceMode":false,"maintenanceNotice":"","keyPoolStrategy":"smart"}',
  updated_at INTEGER NOT NULL DEFAULT 0 CHECK (updated_at >= 0),
  updated_by TEXT
);

-- ---------------------------------------------------------------------------
-- 11. Admin Audit Logs (Append-Only 5W Compliance Ledger)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id TEXT,
  actor_email TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL DEFAULT 'success' CHECK (outcome IN ('success', 'denied', 'error')),
  summary TEXT NOT NULL DEFAULT '',
  before_state_json TEXT,
  after_state_json TEXT,
  source_ip TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL CHECK (created_at >= 0)
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_created ON admin_audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_action ON admin_audit_logs (action, created_at DESC);

-- ---------------------------------------------------------------------------
-- 12. Server Error Logs (Sanitized Operational Feed)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS server_error_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL,
  route TEXT NOT NULL,
  method TEXT NOT NULL,
  status_code INTEGER NOT NULL CHECK (status_code BETWEEN 100 AND 599),
  error_code TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'error' CHECK (severity IN ('info', 'warn', 'error')),
  user_id TEXT,
  model_id TEXT,
  latency_ms INTEGER NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
  summary TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL CHECK (created_at >= 0)
);

CREATE INDEX IF NOT EXISTS idx_server_error_logs_created ON server_error_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_server_error_logs_code ON server_error_logs (error_code, created_at DESC);

-- ---------------------------------------------------------------------------
-- 13. Rate Limit Buckets (Per-User & Per-IP Sliding Window)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  bucket_key TEXT PRIMARY KEY NOT NULL,
  window_start_ms INTEGER NOT NULL CHECK (window_start_ms >= 0),
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_updated ON rate_limit_buckets (updated_at);

-- ---------------------------------------------------------------------------
-- 14. Refresh Tokens (Single-Use Rotating Families with Reuse Detection)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS refresh_tokens (
  jti TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  family_id TEXT NOT NULL,
  token_hash TEXT NOT NULL CHECK (length(token_hash) = 64),
  expires_at INTEGER NOT NULL CHECK (expires_at >= 0),
  revoked_at INTEGER CHECK (revoked_at IS NULL OR revoked_at >= 0),
  replaced_by_jti TEXT,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user_family ON refresh_tokens (user_id, family_id);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_expires ON refresh_tokens (expires_at);

-- ---------------------------------------------------------------------------
-- 15. Provider API Keys (Encrypted Multi-Gemini Key Pool)
-- ---------------------------------------------------------------------------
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

CREATE INDEX IF NOT EXISTS idx_provider_api_keys_provider_enabled ON provider_api_keys (provider, enabled, status);
CREATE INDEX IF NOT EXISTS idx_provider_api_keys_created ON provider_api_keys (created_at DESC);

-- ---------------------------------------------------------------------------
-- Seed Default AI Models (gemini-flash-lite-latest as Default Fast & Deep)
-- ---------------------------------------------------------------------------
INSERT OR IGNORE INTO ai_models (
  id, display_name, provider, tier, roles_json, enabled, supports_audio, supports_native_ogg,
  supports_streaming, priority, max_context_tokens, input_cost_per_1m_usd, output_cost_per_1m_usd,
  description, is_default_fast, is_default_deep, created_at, updated_at
) VALUES
  ('gemini-flash-lite-latest', 'Gemini Flash Lite', 'gemini', 'fast', '["fast","deep"]', 1, 1, 1, 1, 10, 1048576, 0.075, 0.30, 'Fast everyday lecture note capture and structured summaries.', 1, 1, 1765450000000, 1765450000000),
  ('gemini-2.5-flash', 'Gemini 2.5 Flash', 'gemini', 'balanced', '["fast","deep"]', 0, 1, 1, 1, 20, 1048576, 0.30, 2.50, 'Balanced reasoning and rich multi-section lecture synthesis.', 0, 0, 1765450000000, 1765450000000),
  ('gemini-2.5-pro', 'Gemini 2.5 Pro', 'gemini', 'deep', '["deep"]', 0, 1, 1, 1, 30, 2097152, 1.25, 10.00, 'Deep academic synthesis for complex technical and math lectures.', 0, 0, 1765450000000, 1765450000000),
  ('gpt-4o-transcribe', 'GPT-4o Transcribe', 'openai_transcriptions', 'fast', '["fast"]', 0, 1, 1, 0, 40, 128000, 2.50, 10.00, 'Direct speech transcription via OpenAI audio service.', 0, 0, 1765450000000, 1765450000000),
  ('gpt-4o-audio-preview', 'GPT-4o Audio', 'openai_chat_input_audio', 'deep', '["fast","deep"]', 0, 1, 0, 1, 50, 128000, 2.50, 10.00, 'Multimodal audio-to-notes synthesis via OpenAI service.', 0, 0, 1765450000000, 1765450000000);

INSERT OR IGNORE INTO system_config (id, updated_at)
VALUES (1, 1765450000000);
