-- Keyleaf Cloudflare D1 Additive Migration 0005
-- Enforces single-model server catalog (`gemini-3.1-flash-lite` ONLY),
-- adds `aiplatform.googleapis.com` to `system_config.allowed_upstream_hosts_json` for Vertex AI Express Mode (`AQ.`),
-- and recovers Gemini keys stuck in `cooldown` due to the previous `NETWORK_ERROR` fetch-binding bug.
-- NOTE: Cloudflare D1 rejects explicit BEGIN/COMMIT statements inside migration files.

-- 1. Remove every model other than `gemini-3.1-flash-lite`
DELETE FROM ai_models
WHERE id <> 'gemini-3.1-flash-lite';

-- 2. Ensure `gemini-3.1-flash-lite` exists as the sole enabled Fast & Deep default model
INSERT INTO ai_models (
  id, display_name, provider, tier, roles_json, enabled,
  supports_audio, supports_native_ogg, supports_streaming, priority,
  max_context_tokens, input_cost_per_1m_usd, output_cost_per_1m_usd,
  description, is_default_fast, is_default_deep, created_at, updated_at
) VALUES (
  'gemini-3.1-flash-lite',
  'Gemini 3.1 Flash-Lite',
  'gemini',
  'fast',
  '["fast","deep"]',
  1,
  1,
  1,
  1,
  10,
  1048576,
  0.25,
  1.50,
  'Fast multimodal lecture note capture, math and diagram structuring, and live Q&A.',
  1,
  1,
  1765450000000,
  1765450000000
)
ON CONFLICT(id) DO UPDATE SET
  display_name = excluded.display_name,
  provider = excluded.provider,
  tier = excluded.tier,
  roles_json = excluded.roles_json,
  enabled = 1,
  supports_audio = 1,
  supports_native_ogg = 1,
  supports_streaming = 1,
  priority = 10,
  max_context_tokens = 1048576,
  input_cost_per_1m_usd = 0.25,
  output_cost_per_1m_usd = 1.50,
  description = excluded.description,
  is_default_fast = 1,
  is_default_deep = 1,
  updated_at = excluded.updated_at;

-- 3. Idempotently allow Vertex AI Express Mode (`aiplatform.googleapis.com`) in system_config
UPDATE system_config
SET allowed_upstream_hosts_json = json_insert(
  allowed_upstream_hosts_json,
  '$[#]',
  'aiplatform.googleapis.com'
)
WHERE id = 1
  AND json_valid(allowed_upstream_hosts_json) = 1
  AND json_type(allowed_upstream_hosts_json) = 'array'
  AND NOT EXISTS (
    SELECT 1
    FROM json_each(system_config.allowed_upstream_hosts_json)
    WHERE lower(value) = 'aiplatform.googleapis.com'
  );

-- 4. Clear transient cooldown caused by the workerd unbound-fetch NETWORK_ERROR bug
UPDATE provider_api_keys
SET status = CASE WHEN enabled = 1 THEN 'healthy' ELSE 'disabled' END,
    cooldown_until = NULL,
    consecutive_errors = 0,
    last_error_code = NULL
WHERE status = 'cooldown'
  AND last_error_code = 'NETWORK_ERROR';
