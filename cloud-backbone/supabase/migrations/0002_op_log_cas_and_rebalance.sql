-- Keyleaf Cloud Backbone — Migration 0002: Server-Authoritative Op-Log CAS & Rebalance RPCs
-- Implements ADR-003:
--   1. apply_sync_op(...) — SECURITY INVOKER enforcing auth.uid() ownership, client_op_id
--      idempotency, single-source user_locked CAS (AI/synthesis ops return CONFLICT instead of
--      overwriting user_locked blocks; user edits/unlocks update cleanly), and base-62 sort_key validation.
--   2. rebalance_lecture_sort_keys(p_lecture_id) — SECURITY INVOKER acquiring pg_advisory_xact_lock,
--      verifying ownership, recomputing evenly spaced base-62 FractionalIndex keys (0-9A-Za-z + 'V'),
--      incrementing rebalance_epoch, and appending an authoritative Op-Log rebalance entry.

BEGIN;

-- ---------------------------------------------------------------------------
-- Helper 1: Base-62 FractionalIndex key validator (matches web-canvas & Worker)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_valid_fractional_key(p_key text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  SELECT p_key ~ '^[0-9A-Za-z]{1,128}$' AND right(p_key, 1) <> '0';
$$;

-- ---------------------------------------------------------------------------
-- Helper 2: Fixed-width base-62 encoder (0-9A-Za-z, matches FractionalIndex)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.encode_base62_fixed(p_value bigint, p_width integer)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
STRICT
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_alphabet CONSTANT text := '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  v_remaining bigint := p_value;
  v_out text := '';
  v_pos integer;
  v_digit integer;
BEGIN
  IF p_value < 0 OR p_width < 1 OR p_width > 64 THEN
    RAISE EXCEPTION 'Invalid base-62 encoding parameters' USING ERRCODE = '22023';
  END IF;

  FOR v_pos IN 1..p_width LOOP
    v_digit := (v_remaining % 62)::integer;
    v_out := substr(v_alphabet, v_digit + 1, 1) || v_out;
    v_remaining := v_remaining / 62;
  END LOOP;

  IF v_remaining > 0 THEN
    RAISE EXCEPTION 'Base-62 value overflow for width %', p_width USING ERRCODE = '22003';
  END IF;

  RETURN v_out;
END;
$$;

-- ---------------------------------------------------------------------------
-- Helper 3: Safe JSONB non-negative integer check (avoids uncaught 22P02 casts)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_valid_optional_non_negative_bigint(p_payload jsonb, p_key text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN p_payload IS NULL OR NOT (p_payload ? p_key) OR p_payload->p_key = 'null'::jsonb THEN true
    WHEN jsonb_typeof(p_payload->p_key) = 'number'
      AND (p_payload->>p_key) ~ '^[0-9]{1,18}$' THEN true
    ELSE false
  END;
$$;

-- ---------------------------------------------------------------------------
-- RPC 1: apply_sync_op — Idempotent Op-Log Sync with Single-Source user_locked CAS
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_sync_op(
  p_client_op_id text,
  p_lecture_id text,
  p_op_kind text,
  p_actor text,
  p_entity_id text,
  p_payload jsonb,
  p_base_revision integer DEFAULT NULL
)
RETURNS TABLE (
  outcome text,
  server_seq bigint,
  revision integer,
  conflict_reason text,
  needs_rebalance boolean
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_existing_seq bigint;
  v_existing_rev integer;
  v_lecture_exists boolean;
  v_block public.note_blocks%ROWTYPE;
  v_sort_key text;
  v_replacement_id text;
  v_replacement_sort_key text;
  v_next_rev integer := 1;
  v_seq bigint;
  v_now_ms bigint := (extract(epoch FROM clock_timestamp()) * 1000)::bigint;
  v_needs_rebalance boolean := false;
  v_target_status text;
  v_updated_at bigint;
  v_audio_start_ms bigint;
  v_audio_end_ms bigint;
  v_superseded_by text;
  v_block_type text;
  v_callout_kind text;
  v_code_lang text;
  v_replacement jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '28000';
  END IF;

  IF p_client_op_id IS NULL OR char_length(p_client_op_id) < 1 OR char_length(p_client_op_id) > 128 THEN
    RAISE EXCEPTION 'Invalid client_op_id' USING ERRCODE = '22023';
  END IF;

  -- Reserve 'rebalance:' prefix exclusively for server-side rebalance_lecture_sort_keys.
  IF p_client_op_id LIKE 'rebalance:%' THEN
    RAISE EXCEPTION 'Reserved client_op_id prefix' USING ERRCODE = '42501';
  END IF;

  IF p_entity_id IS NULL OR char_length(p_entity_id) < 1 OR char_length(p_entity_id) > 128 THEN
    RAISE EXCEPTION 'Invalid entity_id' USING ERRCODE = '22023';
  END IF;

  -- Clients may only submit user or ai_synthesis ops; system_rebalance is server-only.
  IF p_actor NOT IN ('user', 'ai_synthesis') THEN
    RAISE EXCEPTION 'Invalid sync actor' USING ERRCODE = '42501';
  END IF;

  IF p_op_kind NOT IN (
    'insert_block',
    'update_block',
    'retract_block',
    'replace_block',
    'delete_block',
    'user_edit_block',
    'unlock_block'
  ) THEN
    RAISE EXCEPTION 'Unsupported op_kind' USING ERRCODE = '22023';
  END IF;

  IF p_lecture_id IS NULL OR p_lecture_id !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' THEN
    RAISE EXCEPTION 'Invalid lecture_id' USING ERRCODE = '22023';
  END IF;

  -- Serialize all writes & rebalances for this (user, lecture) transactionally.
  PERFORM pg_advisory_xact_lock(
    hashtextextended(v_uid::text || ':lecture:' || p_lecture_id, 0)
  );

  -- 1. Idempotency check on (user_id, client_op_id)
  SELECT so.server_seq, so.resulting_revision
    INTO v_existing_seq, v_existing_rev
  FROM public.sync_ops AS so
  WHERE so.user_id = v_uid
    AND so.client_op_id = p_client_op_id;

  IF FOUND THEN
    RETURN QUERY SELECT 'DUPLICATE'::text, v_existing_seq, v_existing_rev, NULL::text, false;
    RETURN;
  END IF;

  -- 2. Verify lecture ownership under caller RLS context
  SELECT EXISTS (
    SELECT 1
    FROM public.lectures AS l
    WHERE l.user_id = v_uid
      AND l.id = p_lecture_id
      AND l.deleted_at IS NULL
  ) INTO v_lecture_exists;

  IF NOT v_lecture_exists THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text, NULL::bigint, NULL::integer, 'LECTURE_NOT_FOUND'::text, false;
    RETURN;
  END IF;

  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RETURN QUERY SELECT 'INVALID'::text, NULL::bigint, NULL::integer, 'INVALID_PAYLOAD'::text, false;
    RETURN;
  END IF;

  -- Guard numeric JSONB fields before ::bigint casts to prevent uncaught 22P02 errors.
  IF NOT public.is_valid_optional_non_negative_bigint(p_payload, 'updatedAt')
     OR NOT public.is_valid_optional_non_negative_bigint(p_payload, 'audioStartMs')
     OR NOT public.is_valid_optional_non_negative_bigint(p_payload, 'audioEndMs') THEN
    RETURN QUERY SELECT 'INVALID'::text, NULL::bigint, NULL::integer, 'INVALID_PAYLOAD'::text, false;
    RETURN;
  END IF;

  v_updated_at := COALESCE((p_payload->>'updatedAt')::bigint, v_now_ms);

  -- Validate optional string/enum fields shared across block ops.
  IF (p_payload ? 'contentMd' AND p_payload->'contentMd' <> 'null'::jsonb AND jsonb_typeof(p_payload->'contentMd') <> 'string')
     OR (p_payload ? 'codeLang' AND p_payload->'codeLang' <> 'null'::jsonb AND (jsonb_typeof(p_payload->'codeLang') <> 'string' OR char_length(p_payload->>'codeLang') > 40))
     OR (p_payload ? 'type' AND p_payload->'type' <> 'null'::jsonb AND (jsonb_typeof(p_payload->'type') <> 'string' OR (p_payload->>'type') NOT IN ('h1','h2','h3','paragraph','bullet','numbered','callout','code','math','divider','audio_bookmark')))
     OR (p_payload ? 'status' AND p_payload->'status' <> 'null'::jsonb AND (jsonb_typeof(p_payload->'status') <> 'string' OR (p_payload->>'status') NOT IN ('draft','stable','retracted','user_locked')))
     OR (p_payload ? 'calloutKind' AND p_payload->'calloutKind' <> 'null'::jsonb AND (jsonb_typeof(p_payload->'calloutKind') <> 'string' OR (p_payload->>'calloutKind') NOT IN ('definition','warning','exam_tip','note'))) THEN
    RETURN QUERY SELECT 'INVALID'::text, NULL::bigint, NULL::integer, 'INVALID_PAYLOAD'::text, false;
    RETURN;
  END IF;

  IF p_payload ? 'supersededBy' AND p_payload->'supersededBy' <> 'null'::jsonb THEN
    IF jsonb_typeof(p_payload->'supersededBy') <> 'string'
       OR (p_payload->>'supersededBy') !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' THEN
      RETURN QUERY SELECT 'INVALID'::text, NULL::bigint, NULL::integer, 'INVALID_PAYLOAD'::text, false;
      RETURN;
    END IF;
    v_superseded_by := p_payload->>'supersededBy';
  ELSE
    v_superseded_by := NULL;
  END IF;

  -- 3. Execute block op with single-source user_locked & revision CAS
  IF p_op_kind = 'insert_block' THEN
    v_sort_key := p_payload->>'sortKey';
    IF v_sort_key IS NULL OR NOT public.is_valid_fractional_key(v_sort_key) THEN
      RETURN QUERY SELECT 'INVALID'::text, NULL::bigint, NULL::integer, 'INVALID_SORT_KEY'::text, false;
      RETURN;
    END IF;

    v_audio_start_ms := COALESCE((p_payload->>'audioStartMs')::bigint, 0);
    v_audio_end_ms := COALESCE((p_payload->>'audioEndMs')::bigint, v_audio_start_ms);
    IF v_audio_end_ms < v_audio_start_ms THEN
      RETURN QUERY SELECT 'INVALID'::text, NULL::bigint, NULL::integer, 'INVALID_PAYLOAD'::text, false;
      RETURN;
    END IF;

    v_target_status := COALESCE(p_payload->>'status', CASE WHEN p_actor = 'user' THEN 'user_locked' ELSE 'draft' END);
    IF p_actor = 'ai_synthesis' AND v_target_status = 'user_locked' THEN
      v_target_status := 'draft';
    END IF;

    -- Prevent silent overwrite if block already exists
    SELECT * INTO v_block
    FROM public.note_blocks AS nb
    WHERE nb.user_id = v_uid
      AND nb.id = p_entity_id
    FOR UPDATE;

    IF FOUND THEN
      RETURN QUERY SELECT 'CONFLICT'::text, NULL::bigint, v_block.revision, 'BLOCK_ALREADY_EXISTS'::text, false;
      RETURN;
    END IF;

    -- Gate RLS-protected writes to note_blocks and sync_ops via transaction-local GUC.
    PERFORM pg_catalog.set_config('keyleaf.in_sync_rpc', '1', true);

    INSERT INTO public.note_blocks (
      id,
      user_id,
      lecture_id,
      sort_key,
      type,
      content_md,
      code_lang,
      callout_kind,
      audio_start_ms,
      audio_end_ms,
      status,
      superseded_by,
      revision,
      updated_at
    ) VALUES (
      p_entity_id,
      v_uid,
      p_lecture_id,
      v_sort_key,
      COALESCE(p_payload->>'type', 'paragraph'),
      COALESCE(p_payload->>'contentMd', ''),
      p_payload->>'codeLang',
      p_payload->>'calloutKind',
      v_audio_start_ms,
      v_audio_end_ms,
      v_target_status,
      NULL,
      1,
      v_updated_at
    );

    v_next_rev := 1;
    v_needs_rebalance := char_length(v_sort_key) > 48;

  ELSIF p_op_kind IN ('update_block', 'user_edit_block', 'unlock_block', 'retract_block', 'delete_block') THEN
    SELECT * INTO v_block
    FROM public.note_blocks AS nb
    WHERE nb.user_id = v_uid
      AND nb.lecture_id = p_lecture_id
      AND nb.id = p_entity_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RETURN QUERY SELECT 'NOT_FOUND'::text, NULL::bigint, NULL::integer, 'BLOCK_NOT_FOUND'::text, false;
      RETURN;
    END IF;

    -- Single-source user_locked CAS: AI/synthesis NEVER mutates a user_locked block.
    IF p_actor = 'ai_synthesis' AND v_block.status = 'user_locked' THEN
      RETURN QUERY SELECT 'CONFLICT'::text, NULL::bigint, v_block.revision, 'USER_LOCKED'::text, false;
      RETURN;
    END IF;

    -- Only user actors may invoke user_edit_block or unlock_block.
    IF p_actor <> 'user' AND p_op_kind IN ('user_edit_block', 'unlock_block') THEN
      RETURN QUERY SELECT 'CONFLICT'::text, NULL::bigint, v_block.revision, 'USER_ACTOR_REQUIRED'::text, false;
      RETURN;
    END IF;

    -- Optimistic concurrency revision CAS when client provides base_revision.
    IF p_base_revision IS NOT NULL AND v_block.revision <> p_base_revision THEN
      RETURN QUERY SELECT 'CONFLICT'::text, NULL::bigint, v_block.revision, 'REVISION_MISMATCH'::text, false;
      RETURN;
    END IF;

    v_sort_key := COALESCE(p_payload->>'sortKey', v_block.sort_key);
    IF NOT public.is_valid_fractional_key(v_sort_key) THEN
      RETURN QUERY SELECT 'INVALID'::text, NULL::bigint, v_block.revision, 'INVALID_SORT_KEY'::text, false;
      RETURN;
    END IF;

    v_next_rev := v_block.revision + 1;

    IF p_op_kind = 'delete_block' THEN
      PERFORM pg_catalog.set_config('keyleaf.in_sync_rpc', '1', true);
      DELETE FROM public.note_blocks
      WHERE user_id = v_uid
        AND lecture_id = p_lecture_id
        AND id = p_entity_id;
    ELSIF p_op_kind = 'retract_block' THEN
      PERFORM pg_catalog.set_config('keyleaf.in_sync_rpc', '1', true);
      UPDATE public.note_blocks
      SET status = 'retracted',
          superseded_by = v_superseded_by,
          revision = v_next_rev,
          updated_at = v_updated_at
      WHERE user_id = v_uid
        AND lecture_id = p_lecture_id
        AND id = p_entity_id;
    ELSIF p_op_kind = 'unlock_block' THEN
      PERFORM pg_catalog.set_config('keyleaf.in_sync_rpc', '1', true);
      UPDATE public.note_blocks
      SET status = 'stable',
          revision = v_next_rev,
          updated_at = v_updated_at
      WHERE user_id = v_uid
        AND lecture_id = p_lecture_id
        AND id = p_entity_id;
    ELSIF p_op_kind = 'user_edit_block' THEN
      PERFORM pg_catalog.set_config('keyleaf.in_sync_rpc', '1', true);
      UPDATE public.note_blocks
      SET type = COALESCE(p_payload->>'type', v_block.type),
          content_md = COALESCE(p_payload->>'contentMd', v_block.content_md),
          code_lang = CASE WHEN p_payload ? 'codeLang' THEN p_payload->>'codeLang' ELSE v_block.code_lang END,
          callout_kind = CASE WHEN p_payload ? 'calloutKind' THEN p_payload->>'calloutKind' ELSE v_block.callout_kind END,
          sort_key = v_sort_key,
          status = 'user_locked',
          revision = v_next_rev,
          updated_at = v_updated_at
      WHERE user_id = v_uid
        AND lecture_id = p_lecture_id
        AND id = p_entity_id;
      v_needs_rebalance := char_length(v_sort_key) > 48;
    ELSE
      -- update_block
      v_audio_start_ms := COALESCE((p_payload->>'audioStartMs')::bigint, v_block.audio_start_ms);
      IF p_payload ? 'audioEndMs' AND p_payload->'audioEndMs' <> 'null'::jsonb THEN
        v_audio_end_ms := (p_payload->>'audioEndMs')::bigint;
        IF v_audio_end_ms < v_audio_start_ms THEN
          RETURN QUERY SELECT 'INVALID'::text, NULL::bigint, v_block.revision, 'INVALID_PAYLOAD'::text, false;
          RETURN;
        END IF;
      ELSE
        v_audio_end_ms := GREATEST(v_audio_start_ms, v_block.audio_end_ms);
      END IF;

      v_target_status := COALESCE(p_payload->>'status', v_block.status);
      IF p_actor = 'ai_synthesis' AND v_target_status = 'user_locked' THEN
        v_target_status := v_block.status;
      END IF;

      PERFORM pg_catalog.set_config('keyleaf.in_sync_rpc', '1', true);
      UPDATE public.note_blocks
      SET type = COALESCE(p_payload->>'type', v_block.type),
          content_md = COALESCE(p_payload->>'contentMd', v_block.content_md),
          code_lang = CASE WHEN p_payload ? 'codeLang' THEN p_payload->>'codeLang' ELSE v_block.code_lang END,
          callout_kind = CASE WHEN p_payload ? 'calloutKind' THEN p_payload->>'calloutKind' ELSE v_block.callout_kind END,
          audio_start_ms = v_audio_start_ms,
          audio_end_ms = v_audio_end_ms,
          sort_key = v_sort_key,
          status = v_target_status,
          revision = v_next_rev,
          updated_at = v_updated_at
      WHERE user_id = v_uid
        AND lecture_id = p_lecture_id
        AND id = p_entity_id;
      v_needs_rebalance := char_length(v_sort_key) > 48;
    END IF;

  ELSIF p_op_kind = 'replace_block' THEN
    SELECT * INTO v_block
    FROM public.note_blocks AS nb
    WHERE nb.user_id = v_uid
      AND nb.lecture_id = p_lecture_id
      AND nb.id = p_entity_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RETURN QUERY SELECT 'NOT_FOUND'::text, NULL::bigint, NULL::integer, 'BLOCK_NOT_FOUND'::text, false;
      RETURN;
    END IF;

    IF p_actor = 'ai_synthesis' AND v_block.status = 'user_locked' THEN
      RETURN QUERY SELECT 'CONFLICT'::text, NULL::bigint, v_block.revision, 'USER_LOCKED'::text, false;
      RETURN;
    END IF;

    IF p_base_revision IS NOT NULL AND v_block.revision <> p_base_revision THEN
      RETURN QUERY SELECT 'CONFLICT'::text, NULL::bigint, v_block.revision, 'REVISION_MISMATCH'::text, false;
      RETURN;
    END IF;

    v_replacement := p_payload->'replacement';
    IF v_replacement IS NULL OR jsonb_typeof(v_replacement) <> 'object' THEN
      RETURN QUERY SELECT 'INVALID'::text, NULL::bigint, v_block.revision, 'INVALID_REPLACEMENT_ID'::text, false;
      RETURN;
    END IF;

    v_replacement_id := v_replacement->>'id';
    v_replacement_sort_key := COALESCE(v_replacement->>'sortKey', v_block.sort_key);

    IF v_replacement_id IS NULL OR v_replacement_id !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' THEN
      RETURN QUERY SELECT 'INVALID'::text, NULL::bigint, v_block.revision, 'INVALID_REPLACEMENT_ID'::text, false;
      RETURN;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.note_blocks AS existing_rep
      WHERE existing_rep.user_id = v_uid
        AND existing_rep.id = v_replacement_id
    ) THEN
      RETURN QUERY SELECT 'CONFLICT'::text, NULL::bigint, v_block.revision, 'BLOCK_ALREADY_EXISTS'::text, false;
      RETURN;
    END IF;

    IF NOT public.is_valid_fractional_key(v_replacement_sort_key) THEN
      RETURN QUERY SELECT 'INVALID'::text, NULL::bigint, v_block.revision, 'INVALID_SORT_KEY'::text, false;
      RETURN;
    END IF;

    IF NOT public.is_valid_optional_non_negative_bigint(v_replacement, 'audioStartMs')
       OR NOT public.is_valid_optional_non_negative_bigint(v_replacement, 'audioEndMs')
       OR (v_replacement ? 'contentMd' AND v_replacement->'contentMd' <> 'null'::jsonb AND jsonb_typeof(v_replacement->'contentMd') <> 'string')
       OR (v_replacement ? 'codeLang' AND v_replacement->'codeLang' <> 'null'::jsonb AND (jsonb_typeof(v_replacement->'codeLang') <> 'string' OR char_length(v_replacement->>'codeLang') > 40))
       OR (v_replacement ? 'type' AND v_replacement->'type' <> 'null'::jsonb AND (jsonb_typeof(v_replacement->'type') <> 'string' OR (v_replacement->>'type') NOT IN ('h1','h2','h3','paragraph','bullet','numbered','callout','code','math','divider','audio_bookmark')))
       OR (v_replacement ? 'status' AND v_replacement->'status' <> 'null'::jsonb AND (jsonb_typeof(v_replacement->'status') <> 'string' OR (v_replacement->>'status') NOT IN ('draft','stable','retracted','user_locked')))
       OR (v_replacement ? 'calloutKind' AND v_replacement->'calloutKind' <> 'null'::jsonb AND (jsonb_typeof(v_replacement->'calloutKind') <> 'string' OR (v_replacement->>'calloutKind') NOT IN ('definition','warning','exam_tip','note'))) THEN
      RETURN QUERY SELECT 'INVALID'::text, NULL::bigint, v_block.revision, 'INVALID_PAYLOAD'::text, false;
      RETURN;
    END IF;

    v_audio_start_ms := COALESCE((v_replacement->>'audioStartMs')::bigint, v_block.audio_start_ms);
    IF v_replacement ? 'audioEndMs' AND v_replacement->'audioEndMs' <> 'null'::jsonb THEN
      v_audio_end_ms := (v_replacement->>'audioEndMs')::bigint;
      IF v_audio_end_ms < v_audio_start_ms THEN
        RETURN QUERY SELECT 'INVALID'::text, NULL::bigint, v_block.revision, 'INVALID_PAYLOAD'::text, false;
        RETURN;
      END IF;
    ELSE
      v_audio_end_ms := GREATEST(v_audio_start_ms, v_block.audio_end_ms);
    END IF;

    v_block_type := COALESCE(v_replacement->>'type', v_block.type);
    v_code_lang := v_replacement->>'codeLang';
    v_callout_kind := v_replacement->>'calloutKind';

    v_next_rev := v_block.revision + 1;

    PERFORM pg_catalog.set_config('keyleaf.in_sync_rpc', '1', true);

    UPDATE public.note_blocks
    SET status = 'retracted',
        superseded_by = v_replacement_id,
        revision = v_next_rev,
        updated_at = v_updated_at
    WHERE user_id = v_uid
      AND lecture_id = p_lecture_id
      AND id = p_entity_id;

    INSERT INTO public.note_blocks (
      id,
      user_id,
      lecture_id,
      sort_key,
      type,
      content_md,
      code_lang,
      callout_kind,
      audio_start_ms,
      audio_end_ms,
      status,
      superseded_by,
      revision,
      updated_at
    ) VALUES (
      v_replacement_id,
      v_uid,
      p_lecture_id,
      v_replacement_sort_key,
      v_block_type,
      COALESCE(v_replacement->>'contentMd', ''),
      v_code_lang,
      v_callout_kind,
      v_audio_start_ms,
      v_audio_end_ms,
      CASE
        WHEN p_actor = 'ai_synthesis' THEN COALESCE(NULLIF(v_replacement->>'status', 'user_locked'), 'stable')
        ELSE COALESCE(v_replacement->>'status', 'user_locked')
      END,
      NULL,
      1,
      v_updated_at
    );

    v_needs_rebalance := char_length(v_replacement_sort_key) > 48;
  END IF;

  -- 4. Append authoritative Op-Log record
  INSERT INTO public.sync_ops (
    user_id,
    client_op_id,
    lecture_id,
    entity_type,
    entity_id,
    op_kind,
    actor,
    base_revision,
    resulting_revision,
    payload
  ) VALUES (
    v_uid,
    p_client_op_id,
    p_lecture_id,
    'note_block',
    p_entity_id,
    p_op_kind,
    p_actor,
    p_base_revision,
    v_next_rev,
    COALESCE(p_payload, '{}'::jsonb)
  )
  RETURNING sync_ops.server_seq INTO v_seq;

  PERFORM pg_catalog.set_config('keyleaf.in_sync_rpc', '', true);

  RETURN QUERY SELECT 'APPLIED'::text, v_seq, v_next_rev, NULL::text, v_needs_rebalance;
END;
$$;

-- ---------------------------------------------------------------------------
-- RPC 2: rebalance_lecture_sort_keys — Server-Only FractionalIndex Rebalance
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rebalance_lecture_sort_keys(p_lecture_id text)
RETURNS TABLE (
  rebalance_epoch integer,
  server_seq bigint,
  updated_count integer,
  key_map jsonb
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_current_epoch integer;
  v_next_epoch integer;
  v_block_ids text[];
  v_count integer;
  v_width integer := 1;
  v_capacity bigint := 62;
  v_effective_width integer;
  v_idx integer;
  v_new_key text;
  v_key_map jsonb := '{}'::jsonb;
  v_seq bigint;
  v_now_ms bigint := (extract(epoch FROM clock_timestamp()) * 1000)::bigint;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '28000';
  END IF;

  IF p_lecture_id IS NULL OR p_lecture_id !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' THEN
    RAISE EXCEPTION 'Invalid lecture_id' USING ERRCODE = '22023';
  END IF;

  -- Acquire transaction-scoped advisory lock serialized with apply_sync_op for this lecture.
  PERFORM pg_advisory_xact_lock(
    hashtextextended(v_uid::text || ':lecture:' || p_lecture_id, 0)
  );

  -- Verify lecture ownership under caller RLS context and lock the lecture row.
  SELECT l.rebalance_epoch
    INTO v_current_epoch
  FROM public.lectures AS l
  WHERE l.user_id = v_uid
    AND l.id = p_lecture_id
    AND l.deleted_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Lecture not found' USING ERRCODE = '42501';
  END IF;

  -- Lock and collect all lecture blocks in deterministic bytewise ASCII sort_key order.
  SELECT COALESCE(array_agg(ordered.id ORDER BY ordered.sort_key COLLATE "C" ASC, ordered.id COLLATE "C" ASC), ARRAY[]::text[])
    INTO v_block_ids
  FROM (
    SELECT nb.id, nb.sort_key
    FROM public.note_blocks AS nb
    WHERE nb.user_id = v_uid
      AND nb.lecture_id = p_lecture_id
    ORDER BY nb.sort_key COLLATE "C" ASC, nb.id COLLATE "C" ASC
    FOR UPDATE
  ) AS ordered;

  v_count := COALESCE(array_length(v_block_ids, 1), 0);

  WHILE v_capacity <= v_count LOOP
    v_width := v_width + 1;
    v_capacity := v_capacity * 62;
  END LOOP;
  v_effective_width := GREATEST(v_width, 4);

  -- Gate RLS-protected writes to note_blocks and sync_ops via transaction-local GUC.
  PERFORM pg_catalog.set_config('keyleaf.in_sync_rpc', '1', true);

  -- Assign evenly spaced base-62 keys ending with MID_CHAR 'V' (preserving status & content_md).
  FOR v_idx IN 1..v_count LOOP
    v_new_key := public.encode_base62_fixed(v_idx::bigint, v_effective_width) || 'V';
    UPDATE public.note_blocks
    SET sort_key = v_new_key,
        updated_at = v_now_ms
    WHERE user_id = v_uid
      AND lecture_id = p_lecture_id
      AND id = v_block_ids[v_idx];

    v_key_map := v_key_map || jsonb_build_object(v_block_ids[v_idx], v_new_key);
  END LOOP;

  v_next_epoch := v_current_epoch + 1;

  UPDATE public.lectures
  SET rebalance_epoch = v_next_epoch,
      updated_at = v_now_ms
  WHERE user_id = v_uid
    AND id = p_lecture_id;

  -- Record authoritative Op-Log rebalance entry (zero client-side offline rebalance per ADR-003).
  INSERT INTO public.sync_ops (
    user_id,
    client_op_id,
    lecture_id,
    entity_type,
    entity_id,
    op_kind,
    actor,
    rebalance_epoch,
    payload
  ) VALUES (
    v_uid,
    'rebalance:' || p_lecture_id || ':' || v_next_epoch::text,
    p_lecture_id,
    'rebalance',
    p_lecture_id,
    'rebalance_lecture_keys',
    'system_rebalance',
    v_next_epoch,
    jsonb_build_object(
      'lectureId', p_lecture_id,
      'rebalanceEpoch', v_next_epoch,
      'keyMap', v_key_map
    )
  )
  RETURNING sync_ops.server_seq INTO v_seq;

  PERFORM pg_catalog.set_config('keyleaf.in_sync_rpc', '', true);

  RETURN QUERY SELECT v_next_epoch, v_seq, v_count, v_key_map;
END;
$$;

-- Least-privilege execution grants
REVOKE ALL ON FUNCTION public.is_valid_fractional_key(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.encode_base62_fixed(bigint, integer) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_valid_optional_non_negative_bigint(jsonb, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.apply_sync_op(text, text, text, text, text, jsonb, integer) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rebalance_lecture_sort_keys(text) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.is_valid_fractional_key(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.encode_base62_fixed(bigint, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_valid_optional_non_negative_bigint(jsonb, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.apply_sync_op(text, text, text, text, text, jsonb, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rebalance_lecture_sort_keys(text) TO authenticated;

COMMIT;
