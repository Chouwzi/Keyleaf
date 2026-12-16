-- Keyleaf Cloud Backbone — Supabase Postgres Migration 0004
-- Incremental migration for Multi-Gemini Key Pool (AES-256-GCM encrypted provider keys)
-- and system_config.features.keyPoolStrategy backfill.
--
-- Security Invariants:
--   1. public.provider_api_keys declares BOTH ENABLE ROW LEVEL SECURITY and FORCE ROW LEVEL SECURITY.
--   2. Explicit SELECT, INSERT, UPDATE, and DELETE deny-all policies for authenticated.
--   3. REVOKE ALL FROM PUBLIC, anon, and authenticated (service-role / Worker-only table).
--   4. Zero plaintext secrets stored in database tables; encrypted_secret enforces 'v1:%' envelope.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Provider API Keys (Encrypted Multi-Gemini Key Pool — Admin/Worker Only)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.provider_api_keys (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'),
  provider text NOT NULL DEFAULT 'gemini' CHECK (provider IN ('gemini')),
  label text NOT NULL DEFAULT '' CHECK (char_length(label) <= 120),
  masked_hint text NOT NULL CHECK (char_length(masked_hint) BETWEEN 1 AND 32),
  key_fingerprint text NOT NULL UNIQUE CHECK (char_length(key_fingerprint) = 64),
  encrypted_secret text NOT NULL CHECK (encrypted_secret LIKE 'v1:%'),
  enabled boolean NOT NULL DEFAULT true,
  weight integer NOT NULL DEFAULT 1 CHECK (weight >= 1 AND weight <= 10),
  status text NOT NULL DEFAULT 'healthy' CHECK (status IN ('healthy', 'cooldown', 'invalid', 'disabled')),
  cooldown_until bigint CHECK (cooldown_until IS NULL OR cooldown_until >= 0),
  consecutive_errors integer NOT NULL DEFAULT 0 CHECK (consecutive_errors >= 0),
  last_error_code text CHECK (last_error_code IS NULL OR char_length(last_error_code) <= 64),
  last_used_at bigint CHECK (last_used_at IS NULL OR last_used_at >= 0),
  last_latency_ms integer CHECK (last_latency_ms IS NULL OR last_latency_ms >= 0),
  ewma_latency_ms double precision CHECK (ewma_latency_ms IS NULL OR ewma_latency_ms >= 0),
  total_requests bigint NOT NULL DEFAULT 0 CHECK (total_requests >= 0),
  total_errors bigint NOT NULL DEFAULT 0 CHECK (total_errors >= 0),
  created_at bigint NOT NULL CHECK (created_at >= 0),
  updated_at bigint NOT NULL CHECK (updated_at >= 0)
);

CREATE INDEX IF NOT EXISTS idx_provider_api_keys_provider_enabled
  ON public.provider_api_keys (provider, enabled, status);

CREATE INDEX IF NOT EXISTS idx_provider_api_keys_created
  ON public.provider_api_keys (created_at DESC);

ALTER TABLE public.provider_api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.provider_api_keys FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS provider_api_keys_select_denied ON public.provider_api_keys;
CREATE POLICY provider_api_keys_select_denied ON public.provider_api_keys
  FOR SELECT TO authenticated
  USING (false);

DROP POLICY IF EXISTS provider_api_keys_insert_denied ON public.provider_api_keys;
CREATE POLICY provider_api_keys_insert_denied ON public.provider_api_keys
  FOR INSERT TO authenticated
  WITH CHECK (false);

DROP POLICY IF EXISTS provider_api_keys_update_denied ON public.provider_api_keys;
CREATE POLICY provider_api_keys_update_denied ON public.provider_api_keys
  FOR UPDATE TO authenticated
  USING (false)
  WITH CHECK (false);

DROP POLICY IF EXISTS provider_api_keys_delete_denied ON public.provider_api_keys;
CREATE POLICY provider_api_keys_delete_denied ON public.provider_api_keys
  FOR DELETE TO authenticated
  USING (false);

REVOKE ALL ON public.provider_api_keys FROM PUBLIC;
REVOKE ALL ON public.provider_api_keys FROM anon;
REVOKE ALL ON public.provider_api_keys FROM authenticated;

-- ---------------------------------------------------------------------------
-- 2. System Config Key Pool Strategy Default & Idempotent Backfill
-- ---------------------------------------------------------------------------
ALTER TABLE public.system_config
  ALTER COLUMN features SET DEFAULT '{"hostedSynthesisEnabled":true,"byokAllowed":true,"registrationEnabled":true,"maintenanceMode":false,"maintenanceNotice":"","keyPoolStrategy":"smart"}'::jsonb;

INSERT INTO public.system_config (id, updated_at)
VALUES (1, 1765450000000)
ON CONFLICT (id) DO NOTHING;

UPDATE public.system_config
SET features = jsonb_set(
  features,
  '{keyPoolStrategy}',
  to_jsonb(COALESCE(features->>'keyPoolStrategy', 'smart')),
  true
)
WHERE id = 1;

COMMIT;
