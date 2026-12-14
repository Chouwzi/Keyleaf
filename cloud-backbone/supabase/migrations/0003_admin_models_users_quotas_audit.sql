-- Keyleaf Cloud Backbone — Migration 0003: Control Plane, Models Catalog, Users, Quotas, Audit & Entity Sync
-- Security invariants (matching migrations 0001 & 0002):
--   1. Every table declares BOTH ENABLE ROW LEVEL SECURITY and FORCE ROW LEVEL SECURITY.
--   2. Every table declares explicit SELECT, INSERT, UPDATE, and DELETE policies.
--   3. All functions are strictly SECURITY INVOKER with SET search_path = pg_catalog, public (zero SECURITY DEFINER).
--   4. admin_audit_logs is append-only (UPDATE and DELETE denied at GRANT and RLS layers).
--   5. Zero plaintext secrets stored in database tables; provider_api_keys stores AES-256-GCM ciphertext only, encrypted via Worker master secret.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. AI Models Catalog (Issue #78 — Server-Configured Models)
-- ---------------------------------------------------------------------------
CREATE TABLE public.ai_models (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$' AND id NOT LIKE '%..%'),
  display_name text NOT NULL CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 120),
  provider text NOT NULL CHECK (provider IN ('gemini', 'openai_transcriptions', 'openai_chat_input_audio')),
  tier text NOT NULL DEFAULT 'fast' CHECK (tier IN ('fast', 'balanced', 'deep')),
  roles jsonb NOT NULL DEFAULT '["fast","deep"]'::jsonb,
  enabled boolean NOT NULL DEFAULT false,
  supports_audio boolean NOT NULL DEFAULT true,
  supports_native_ogg boolean NOT NULL DEFAULT true,
  supports_streaming boolean NOT NULL DEFAULT true,
  priority integer NOT NULL DEFAULT 100 CHECK (priority >= 0 AND priority <= 10000),
  max_context_tokens integer NOT NULL DEFAULT 1048576 CHECK (max_context_tokens >= 1024),
  input_cost_per_1m_usd double precision NOT NULL DEFAULT 0 CHECK (input_cost_per_1m_usd >= 0),
  output_cost_per_1m_usd double precision NOT NULL DEFAULT 0 CHECK (output_cost_per_1m_usd >= 0),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  is_default_fast boolean NOT NULL DEFAULT false,
  is_default_deep boolean NOT NULL DEFAULT false,
  created_at bigint NOT NULL CHECK (created_at >= 0),
  updated_at bigint NOT NULL CHECK (updated_at >= 0)
);

CREATE INDEX idx_ai_models_enabled_priority
  ON public.ai_models (enabled, priority ASC, id ASC);

CREATE UNIQUE INDEX idx_ai_models_single_default_fast
  ON public.ai_models (is_default_fast) WHERE is_default_fast = true;

CREATE UNIQUE INDEX idx_ai_models_single_default_deep
  ON public.ai_models (is_default_deep) WHERE is_default_deep = true;

ALTER TABLE public.ai_models ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_models FORCE ROW LEVEL SECURITY;

CREATE POLICY ai_models_select_enabled ON public.ai_models
  FOR SELECT TO authenticated
  USING (enabled = true);

CREATE POLICY ai_models_insert_denied ON public.ai_models
  FOR INSERT TO authenticated
  WITH CHECK (false);

CREATE POLICY ai_models_update_denied ON public.ai_models
  FOR UPDATE TO authenticated
  USING (false)
  WITH CHECK (false);

CREATE POLICY ai_models_delete_denied ON public.ai_models
  FOR DELETE TO authenticated
  USING (false);

-- ---------------------------------------------------------------------------
-- 2. User Profiles, RBAC Roles & Monthly Quotas
-- ---------------------------------------------------------------------------
CREATE TABLE public.user_profiles (
  user_id uuid PRIMARY KEY DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  email text NOT NULL UNIQUE CHECK (char_length(btrim(email)) BETWEEN 3 AND 320),
  display_name text NOT NULL DEFAULT '' CHECK (char_length(display_name) <= 120),
  role text NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  suspended_reason text CHECK (suspended_reason IS NULL OR char_length(suspended_reason) <= 400),
  access_mode text NOT NULL DEFAULT 'hosted' CHECK (access_mode IN ('hosted', 'byok', 'hybrid')),
  monthly_request_limit integer NOT NULL DEFAULT 2000 CHECK (monthly_request_limit >= 0),
  monthly_token_limit bigint NOT NULL DEFAULT 5000000 CHECK (monthly_token_limit >= 0),
  r2_storage_limit_bytes bigint NOT NULL DEFAULT 1073741824 CHECK (r2_storage_limit_bytes >= 0),
  monthly_requests_used integer NOT NULL DEFAULT 0 CHECK (monthly_requests_used >= 0),
  monthly_tokens_used bigint NOT NULL DEFAULT 0 CHECK (monthly_tokens_used >= 0),
  quota_reset_at bigint NOT NULL DEFAULT 0 CHECK (quota_reset_at >= 0),
  last_active_at bigint CHECK (last_active_at IS NULL OR last_active_at >= 0),
  created_at bigint NOT NULL CHECK (created_at >= 0),
  updated_at bigint NOT NULL CHECK (updated_at >= 0)
);

CREATE INDEX idx_user_profiles_role_status
  ON public.user_profiles (role, status);

ALTER TABLE public.user_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_profiles FORCE ROW LEVEL SECURITY;

CREATE POLICY user_profiles_select_own ON public.user_profiles
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

-- Profiles are provisioned exclusively by trusted backend/service workflows,
-- preventing self-assigned unlimited quotas, usage forgery, or cross-user email squatting.
CREATE POLICY user_profiles_insert_denied ON public.user_profiles
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id AND false);

-- Users cannot self-escalate role, unsuspend, or raise limits via PostgREST.
CREATE POLICY user_profiles_update_denied ON public.user_profiles
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id AND false)
  WITH CHECK (auth.uid() = user_id AND false);

CREATE POLICY user_profiles_delete_denied ON public.user_profiles
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id AND false);

-- ---------------------------------------------------------------------------
-- 3. Usage Events (Synthesis Telemetry & Billing Accounting)
-- ---------------------------------------------------------------------------
CREATE TABLE public.usage_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  lecture_id text CHECK (lecture_id IS NULL OR lecture_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'),
  action text NOT NULL CHECK (action IN ('chunk_synthesis', 'ask', 'polish', 'rebuild', 'sync', 'audio_upload', 'byok_session')),
  provider text NOT NULL DEFAULT 'gemini',
  model_id text NOT NULL DEFAULT 'gemini-flash-lite-latest',
  client_mode text NOT NULL DEFAULT 'hosted' CHECK (client_mode IN ('hosted', 'byok')),
  status_code integer NOT NULL DEFAULT 200 CHECK (status_code BETWEEN 100 AND 599),
  latency_ms integer NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
  input_tokens integer NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens integer NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  estimated_cost_usd double precision NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
  audio_bytes bigint NOT NULL DEFAULT 0 CHECK (audio_bytes >= 0),
  error_code text,
  created_at bigint NOT NULL CHECK (created_at >= 0)
);

CREATE INDEX idx_usage_events_user_created
  ON public.usage_events (user_id, created_at DESC);

CREATE INDEX idx_usage_events_created_model
  ON public.usage_events (created_at DESC, model_id);

ALTER TABLE public.usage_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.usage_events FORCE ROW LEVEL SECURITY;

CREATE POLICY usage_events_select_own ON public.usage_events
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY usage_events_insert_denied ON public.usage_events
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id AND false);

CREATE POLICY usage_events_update_denied ON public.usage_events
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id AND false)
  WITH CHECK (auth.uid() = user_id AND false);

CREATE POLICY usage_events_delete_denied ON public.usage_events
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id AND false);

-- ---------------------------------------------------------------------------
-- 4. System Configuration (Singleton Row id = 1)
-- ---------------------------------------------------------------------------
CREATE TABLE public.system_config (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  cors_allowed_origins jsonb NOT NULL DEFAULT '["https://app.keyleaf.dev"]'::jsonb,
  allowed_upstream_hosts jsonb NOT NULL DEFAULT '["generativelanguage.googleapis.com","api.openai.com"]'::jsonb,
  rate_limits jsonb NOT NULL DEFAULT '{"synthesisPerMin":30,"synthesisPerDay":1000,"syncOpsPerMin":120,"audioUploadsPerHour":60,"authPerMin":20,"adminPerMin":120,"globalPerMin":600}'::jsonb,
  default_user_quotas jsonb NOT NULL DEFAULT '{"monthlyRequestLimit":2000,"monthlyTokenLimit":5000000,"r2StorageLimitBytes":1073741824}'::jsonb,
  upload_caps jsonb NOT NULL DEFAULT '{"maxAudioUploadBytes":52428800,"maxJsonBodyBytes":1048576,"maxSynthesisBodyBytes":8388608}'::jsonb,
  features jsonb NOT NULL DEFAULT '{"hostedSynthesisEnabled":true,"byokAllowed":true,"registrationEnabled":true,"maintenanceMode":false,"maintenanceNotice":"","keyPoolStrategy":"smart"}'::jsonb,
  updated_at bigint NOT NULL DEFAULT 0 CHECK (updated_at >= 0),
  updated_by uuid
);

ALTER TABLE public.system_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.system_config FORCE ROW LEVEL SECURITY;

CREATE POLICY system_config_select_denied ON public.system_config
  FOR SELECT TO authenticated
  USING (false);

CREATE POLICY system_config_insert_denied ON public.system_config
  FOR INSERT TO authenticated
  WITH CHECK (false);

CREATE POLICY system_config_update_denied ON public.system_config
  FOR UPDATE TO authenticated
  USING (false)
  WITH CHECK (false);

CREATE POLICY system_config_delete_denied ON public.system_config
  FOR DELETE TO authenticated
  USING (false);

-- ---------------------------------------------------------------------------
-- 5. Admin Audit Logs (Append-Only 5W Compliance Ledger)
-- ---------------------------------------------------------------------------
CREATE TABLE public.admin_audit_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id uuid,
  actor_email text NOT NULL DEFAULT '',
  action text NOT NULL CHECK (char_length(btrim(action)) BETWEEN 1 AND 120),
  target_type text NOT NULL CHECK (char_length(btrim(target_type)) BETWEEN 1 AND 80),
  target_id text NOT NULL DEFAULT '',
  outcome text NOT NULL DEFAULT 'success' CHECK (outcome IN ('success', 'denied', 'error')),
  summary text NOT NULL DEFAULT '' CHECK (char_length(summary) <= 500),
  before_state jsonb,
  after_state jsonb,
  source_ip text NOT NULL DEFAULT '',
  created_at bigint NOT NULL CHECK (created_at >= 0)
);

CREATE INDEX idx_admin_audit_logs_created
  ON public.admin_audit_logs (created_at DESC);

ALTER TABLE public.admin_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_audit_logs FORCE ROW LEVEL SECURITY;

CREATE POLICY admin_audit_logs_select_denied ON public.admin_audit_logs
  FOR SELECT TO authenticated
  USING (false);

CREATE POLICY admin_audit_logs_insert_denied ON public.admin_audit_logs
  FOR INSERT TO authenticated
  WITH CHECK (false);

CREATE POLICY admin_audit_logs_update_denied ON public.admin_audit_logs
  FOR UPDATE TO authenticated
  USING (false)
  WITH CHECK (false);

CREATE POLICY admin_audit_logs_delete_denied ON public.admin_audit_logs
  FOR DELETE TO authenticated
  USING (false);

-- ---------------------------------------------------------------------------
-- 6. Server Error Logs (Sanitized Operational Feed — Zero Secrets/Payloads)
-- ---------------------------------------------------------------------------
CREATE TABLE public.server_error_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id text NOT NULL,
  route text NOT NULL,
  method text NOT NULL,
  status_code integer NOT NULL CHECK (status_code BETWEEN 100 AND 599),
  error_code text NOT NULL,
  severity text NOT NULL DEFAULT 'error' CHECK (severity IN ('info', 'warn', 'error')),
  user_id uuid,
  model_id text,
  latency_ms integer NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
  summary text NOT NULL DEFAULT '' CHECK (char_length(summary) <= 300),
  created_at bigint NOT NULL CHECK (created_at >= 0)
);

CREATE INDEX idx_server_error_logs_created
  ON public.server_error_logs (created_at DESC);

ALTER TABLE public.server_error_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.server_error_logs FORCE ROW LEVEL SECURITY;

CREATE POLICY server_error_logs_select_denied ON public.server_error_logs
  FOR SELECT TO authenticated
  USING (false);

CREATE POLICY server_error_logs_insert_denied ON public.server_error_logs
  FOR INSERT TO authenticated
  WITH CHECK (false);

CREATE POLICY server_error_logs_update_denied ON public.server_error_logs
  FOR UPDATE TO authenticated
  USING (false)
  WITH CHECK (false);

CREATE POLICY server_error_logs_delete_denied ON public.server_error_logs
  FOR DELETE TO authenticated
  USING (false);

-- ---------------------------------------------------------------------------
-- 7. Rate Limit Buckets (Sliding Window Counters)
-- ---------------------------------------------------------------------------
CREATE TABLE public.rate_limit_buckets (
  bucket_key text PRIMARY KEY CHECK (char_length(bucket_key) BETWEEN 1 AND 256),
  window_start_ms bigint NOT NULL CHECK (window_start_ms >= 0),
  request_count integer NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  updated_at bigint NOT NULL CHECK (updated_at >= 0)
);

ALTER TABLE public.rate_limit_buckets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rate_limit_buckets FORCE ROW LEVEL SECURITY;

CREATE POLICY rate_limit_buckets_select_denied ON public.rate_limit_buckets
  FOR SELECT TO authenticated
  USING (false);

CREATE POLICY rate_limit_buckets_insert_denied ON public.rate_limit_buckets
  FOR INSERT TO authenticated
  WITH CHECK (false);

CREATE POLICY rate_limit_buckets_update_denied ON public.rate_limit_buckets
  FOR UPDATE TO authenticated
  USING (false)
  WITH CHECK (false);

CREATE POLICY rate_limit_buckets_delete_denied ON public.rate_limit_buckets
  FOR DELETE TO authenticated
  USING (false);

-- ---------------------------------------------------------------------------
-- 7b. Provider API Keys (Encrypted Multi-Gemini Key Pool — Admin/Worker Only)
-- ---------------------------------------------------------------------------
CREATE TABLE public.provider_api_keys (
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

CREATE INDEX idx_provider_api_keys_provider_enabled
  ON public.provider_api_keys (provider, enabled, status);

CREATE INDEX idx_provider_api_keys_created
  ON public.provider_api_keys (created_at DESC);

ALTER TABLE public.provider_api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.provider_api_keys FORCE ROW LEVEL SECURITY;

CREATE POLICY provider_api_keys_select_denied ON public.provider_api_keys
  FOR SELECT TO authenticated
  USING (false);

CREATE POLICY provider_api_keys_insert_denied ON public.provider_api_keys
  FOR INSERT TO authenticated
  WITH CHECK (false);

CREATE POLICY provider_api_keys_update_denied ON public.provider_api_keys
  FOR UPDATE TO authenticated
  USING (false)
  WITH CHECK (false);

CREATE POLICY provider_api_keys_delete_denied ON public.provider_api_keys
  FOR DELETE TO authenticated
  USING (false);

-- ---------------------------------------------------------------------------
-- 8. Seed Default Models (gemini-flash-lite-latest as Default Fast & Deep) & Config
-- ---------------------------------------------------------------------------
INSERT INTO public.ai_models (
  id, display_name, provider, tier, roles, enabled, supports_audio, supports_native_ogg,
  supports_streaming, priority, max_context_tokens, input_cost_per_1m_usd, output_cost_per_1m_usd,
  description, is_default_fast, is_default_deep, created_at, updated_at
) VALUES
  ('gemini-flash-lite-latest', 'Gemini Flash Lite', 'gemini', 'fast', '["fast","deep"]'::jsonb, true, true, true, true, 10, 1048576, 0.075, 0.30, 'Fast everyday lecture note capture and structured summaries.', true, true, 1765450000000, 1765450000000),
  ('gemini-2.5-flash', 'Gemini 2.5 Flash', 'gemini', 'balanced', '["fast","deep"]'::jsonb, false, true, true, true, 20, 1048576, 0.30, 2.50, 'Balanced reasoning and rich multi-section lecture synthesis.', false, false, 1765450000000, 1765450000000),
  ('gemini-2.5-pro', 'Gemini 2.5 Pro', 'gemini', 'deep', '["deep"]'::jsonb, false, true, true, true, 30, 2097152, 1.25, 10.00, 'Deep academic synthesis for complex technical and math lectures.', false, false, 1765450000000, 1765450000000),
  ('gpt-4o-transcribe', 'GPT-4o Transcribe', 'openai_transcriptions', 'fast', '["fast"]'::jsonb, false, true, true, false, 40, 128000, 2.50, 10.00, 'Direct speech transcription via OpenAI audio service.', false, false, 1765450000000, 1765450000000),
  ('gpt-4o-audio-preview', 'GPT-4o Audio', 'openai_chat_input_audio', 'deep', '["fast","deep"]'::jsonb, false, true, false, true, 50, 128000, 2.50, 10.00, 'Multimodal audio-to-notes synthesis via OpenAI service.', false, false, 1765450000000, 1765450000000)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.system_config (id, updated_at)
VALUES (1, 1765450000000)
ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 9. SECURITY INVOKER RPCs (Zero SECURITY DEFINER)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_current_user_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.user_profiles AS up
    WHERE up.user_id = auth.uid()
      AND up.role = 'admin'
      AND up.status = 'active'
  );
$$;

CREATE OR REPLACE FUNCTION public.apply_entity_sync_op(
  p_client_op_id text,
  p_op_kind text,
  p_entity_id text,
  p_payload jsonb
)
RETURNS TABLE (
  outcome text,
  server_seq bigint,
  conflict_reason text
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_existing_seq bigint;
  v_seq bigint;
  v_now_ms bigint := (extract(epoch FROM clock_timestamp()) * 1000)::bigint;
  v_entity_type text;
  v_lecture_id text := NULL;
  v_course_id text := 'course-default';
  v_mic_sensitivity integer := 50;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '28000';
  END IF;

  IF p_client_op_id IS NULL OR char_length(p_client_op_id) < 1 OR char_length(p_client_op_id) > 128 THEN
    RAISE EXCEPTION 'Invalid client_op_id' USING ERRCODE = '22023';
  END IF;

  IF p_client_op_id LIKE 'rebalance:%' THEN
    RAISE EXCEPTION 'Reserved client_op_id prefix' USING ERRCODE = '42501';
  END IF;

  IF p_entity_id IS NULL OR p_entity_id !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' THEN
    RAISE EXCEPTION 'Invalid entity_id' USING ERRCODE = '22023';
  END IF;

  IF p_op_kind NOT IN ('upsert_course', 'delete_course', 'upsert_lecture', 'delete_lecture', 'update_preferences') THEN
    RAISE EXCEPTION 'Unsupported entity op_kind' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended(v_uid::text || ':entity:' || p_entity_id, 0)
  );

  SELECT so.server_seq
    INTO v_existing_seq
  FROM public.sync_ops AS so
  WHERE so.user_id = v_uid
    AND so.client_op_id = p_client_op_id;

  IF FOUND THEN
    RETURN QUERY SELECT 'DUPLICATE'::text, v_existing_seq, NULL::text;
    RETURN;
  END IF;

  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RETURN QUERY SELECT 'INVALID'::text, NULL::bigint, 'INVALID_PAYLOAD'::text;
    RETURN;
  END IF;

  IF p_op_kind = 'upsert_course' THEN
    v_entity_type := 'course';
    INSERT INTO public.courses (id, user_id, title, color_hex, glossary_hint, created_at, updated_at, deleted_at)
    VALUES (
      p_entity_id,
      v_uid,
      COALESCE(NULLIF(left(btrim(p_payload->>'title'), 200), ''), 'Untitled Course'),
      CASE WHEN (p_payload->>'colorHex') ~ '^#[0-9A-Fa-f]{6}$' THEN p_payload->>'colorHex' ELSE '#2563EB' END,
      COALESCE(left(p_payload->>'glossaryHint', 4000), ''),
      v_now_ms,
      v_now_ms,
      NULL
    )
    ON CONFLICT (user_id, id) DO UPDATE
    SET title = EXCLUDED.title,
        color_hex = EXCLUDED.color_hex,
        glossary_hint = EXCLUDED.glossary_hint,
        updated_at = v_now_ms,
        deleted_at = NULL;
  ELSIF p_op_kind = 'delete_course' THEN
    v_entity_type := 'course';
    UPDATE public.courses
    SET deleted_at = v_now_ms, updated_at = v_now_ms
    WHERE user_id = v_uid AND id = p_entity_id;
  ELSIF p_op_kind = 'upsert_lecture' THEN
    v_entity_type := 'lecture';
    v_lecture_id := p_entity_id;
    v_course_id := CASE
      WHEN (p_payload->>'courseId') ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' THEN p_payload->>'courseId'
      ELSE 'course-default'
    END;
    INSERT INTO public.courses (id, user_id, title, color_hex, glossary_hint, created_at, updated_at, deleted_at)
    VALUES (
      v_course_id,
      v_uid,
      CASE WHEN v_course_id = 'course-default' THEN 'General Course' ELSE v_course_id END,
      '#2563EB',
      '',
      v_now_ms,
      v_now_ms,
      NULL
    )
    ON CONFLICT (user_id, id) DO NOTHING;
    INSERT INTO public.lectures (id, user_id, course_id, title, started_at, ended_at, duration_ms, audio_path, status, updated_at, deleted_at)
    VALUES (
      p_entity_id,
      v_uid,
      v_course_id,
      COALESCE(NULLIF(left(btrim(p_payload->>'title'), 300), ''), 'Untitled Lecture'),
      v_now_ms,
      NULL,
      0,
      COALESCE(left(p_payload->>'audioPath', 512), ''),
      CASE WHEN (p_payload->>'status') IN ('RECORDING', 'PAUSED', 'COMPLETED') THEN p_payload->>'status' ELSE 'RECORDING' END,
      v_now_ms,
      NULL
    )
    ON CONFLICT (user_id, id) DO UPDATE
    SET title = EXCLUDED.title,
        status = EXCLUDED.status,
        audio_path = EXCLUDED.audio_path,
        updated_at = v_now_ms,
        deleted_at = NULL;
  ELSIF p_op_kind = 'delete_lecture' THEN
    v_entity_type := 'lecture';
    v_lecture_id := p_entity_id;
    UPDATE public.lectures
    SET deleted_at = v_now_ms, updated_at = v_now_ms
    WHERE user_id = v_uid AND id = p_entity_id;
  ELSE
    v_entity_type := 'studio_preferences';
    IF p_payload ? 'micSensitivity'
       AND jsonb_typeof(p_payload->'micSensitivity') = 'number'
       AND (p_payload->>'micSensitivity') ~ '^-?[0-9]+$' THEN
      v_mic_sensitivity := LEAST(100, GREATEST(0, (p_payload->>'micSensitivity')::integer));
    END IF;
    INSERT INTO public.studio_preferences (user_id, summary_style, custom_summary_prompt, final_review_depth, capture_pace, mic_sensitivity, noise_suppression, auto_record_meetings, save_local_audio_backup, updated_at)
    VALUES (
      v_uid,
      CASE WHEN (p_payload->>'summaryStyle') IN ('auto','study','meeting','concise','custom') THEN p_payload->>'summaryStyle' ELSE 'auto' END,
      COALESCE(left(p_payload->>'customSummaryPrompt', 600), ''),
      CASE WHEN (p_payload->>'finalReviewDepth') IN ('thorough','standard','off') THEN p_payload->>'finalReviewDepth' ELSE 'standard' END,
      CASE WHEN (p_payload->>'capturePace') IN ('balanced','fast') THEN p_payload->>'capturePace' ELSE 'balanced' END,
      v_mic_sensitivity,
      CASE WHEN jsonb_typeof(p_payload->'noiseSuppression') = 'boolean' THEN (p_payload->>'noiseSuppression')::boolean ELSE true END,
      CASE WHEN jsonb_typeof(p_payload->'autoRecordMeetings') = 'boolean' THEN (p_payload->>'autoRecordMeetings')::boolean ELSE false END,
      CASE WHEN jsonb_typeof(p_payload->'saveLocalAudioBackup') = 'boolean' THEN (p_payload->>'saveLocalAudioBackup')::boolean ELSE true END,
      v_now_ms
    )
    ON CONFLICT (user_id) DO UPDATE
    SET summary_style = EXCLUDED.summary_style,
        custom_summary_prompt = EXCLUDED.custom_summary_prompt,
        final_review_depth = EXCLUDED.final_review_depth,
        capture_pace = EXCLUDED.capture_pace,
        mic_sensitivity = EXCLUDED.mic_sensitivity,
        noise_suppression = EXCLUDED.noise_suppression,
        auto_record_meetings = EXCLUDED.auto_record_meetings,
        save_local_audio_backup = EXCLUDED.save_local_audio_backup,
        updated_at = v_now_ms;
  END IF;

  PERFORM pg_catalog.set_config('keyleaf.in_sync_rpc', '1', true);
  INSERT INTO public.sync_ops (
    user_id, client_op_id, lecture_id, entity_type, entity_id, op_kind, actor, payload
  ) VALUES (
    v_uid, p_client_op_id, v_lecture_id, v_entity_type, p_entity_id, p_op_kind, 'user', p_payload
  )
  RETURNING sync_ops.server_seq INTO v_seq;
  PERFORM pg_catalog.set_config('keyleaf.in_sync_rpc', '', true);

  RETURN QUERY SELECT 'APPLIED'::text, v_seq, NULL::text;
END;
$$;

-- ---------------------------------------------------------------------------
-- 10. Least-Privilege Grants (Deny PUBLIC and anon, Keep Audit Append-Only)
-- ---------------------------------------------------------------------------
REVOKE ALL ON
  public.ai_models,
  public.user_profiles,
  public.usage_events,
  public.system_config,
  public.admin_audit_logs,
  public.server_error_logs,
  public.rate_limit_buckets,
  public.provider_api_keys
FROM PUBLIC;

REVOKE ALL ON
  public.ai_models,
  public.user_profiles,
  public.usage_events,
  public.system_config,
  public.admin_audit_logs,
  public.server_error_logs,
  public.rate_limit_buckets,
  public.provider_api_keys
FROM anon;

GRANT SELECT ON public.ai_models TO authenticated;
GRANT SELECT ON public.user_profiles TO authenticated;
GRANT SELECT ON public.usage_events TO authenticated;

REVOKE ALL ON FUNCTION public.is_current_user_admin() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.apply_entity_sync_op(text, text, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_current_user_admin() TO authenticated;
GRANT EXECUTE ON FUNCTION public.apply_entity_sync_op(text, text, text, jsonb) TO authenticated;

COMMIT;
