-- Keyleaf Cloud Backbone — Migration 0001: Core Multi-Tenant Schema & Strict RLS
-- Implements ADR-003 & Multi-Platform Architecture Spec (Sections 4.3, 5.1, 5.2).
-- Security invariants:
--   1. Every table enforces BOTH ENABLE ROW LEVEL SECURITY and FORCE ROW LEVEL SECURITY.
--   2. Composite tenant-scoped foreign keys (user_id, parent_id) prevent cross-tenant FK probing.
--   3. note_blocks.sort_key uses COLLATE "C" for bytewise base-62 ASCII ordering (0-9 < A-Z < a-z).
--   4. sync_ops is strictly append-only (UPDATE and DELETE denied at both GRANT and RLS layers).
--   5. studio_preferences persists ONLY the 8 non-secret fields from contracts/seam/vault.schema.json.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Courses
-- ---------------------------------------------------------------------------
CREATE TABLE public.courses (
  id text NOT NULL CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'),
  user_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (char_length(btrim(title)) >= 1 AND char_length(title) <= 200),
  color_hex text NOT NULL CHECK (color_hex ~ '^#[0-9A-Fa-f]{6}$'),
  glossary_hint text NOT NULL DEFAULT '' CHECK (char_length(glossary_hint) <= 4000),
  created_at bigint NOT NULL CHECK (created_at >= 0),
  updated_at bigint NOT NULL CHECK (updated_at >= 0),
  deleted_at bigint CHECK (deleted_at IS NULL OR deleted_at >= 0),
  PRIMARY KEY (user_id, id)
);

CREATE INDEX idx_courses_user_updated
  ON public.courses (user_id, updated_at DESC);

ALTER TABLE public.courses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.courses FORCE ROW LEVEL SECURITY;

CREATE POLICY courses_select_own ON public.courses
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY courses_insert_own ON public.courses
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY courses_update_own ON public.courses
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY courses_delete_own ON public.courses
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id);

-- ---------------------------------------------------------------------------
-- 2. Lectures
-- ---------------------------------------------------------------------------
CREATE TABLE public.lectures (
  id text NOT NULL CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'),
  user_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  course_id text NOT NULL,
  title text NOT NULL CHECK (char_length(btrim(title)) >= 1 AND char_length(title) <= 300),
  started_at bigint NOT NULL CHECK (started_at >= 0),
  ended_at bigint CHECK (ended_at IS NULL OR ended_at >= started_at),
  duration_ms bigint NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  audio_path text NOT NULL DEFAULT '' CHECK (char_length(audio_path) <= 512),
  status text NOT NULL DEFAULT 'RECORDING'
    CHECK (status IN ('RECORDING', 'PAUSED', 'COMPLETED')),
  rebalance_epoch integer NOT NULL DEFAULT 0 CHECK (rebalance_epoch >= 0),
  updated_at bigint NOT NULL CHECK (updated_at >= 0),
  deleted_at bigint CHECK (deleted_at IS NULL OR deleted_at >= 0),
  PRIMARY KEY (user_id, id),
  CONSTRAINT fk_lectures_course_tenant
    FOREIGN KEY (user_id, course_id)
    REFERENCES public.courses (user_id, id)
    ON DELETE CASCADE
);

CREATE INDEX idx_lectures_user_course
  ON public.lectures (user_id, course_id, started_at DESC);

ALTER TABLE public.lectures ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lectures FORCE ROW LEVEL SECURITY;

CREATE POLICY lectures_select_own ON public.lectures
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY lectures_insert_own ON public.lectures
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY lectures_update_own ON public.lectures
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY lectures_delete_own ON public.lectures
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id);

-- ---------------------------------------------------------------------------
-- 3. Note Blocks (Base-62 FractionalIndex sort_key + user_locked CAS)
-- ---------------------------------------------------------------------------
CREATE TABLE public.note_blocks (
  id text NOT NULL CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'),
  user_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  lecture_id text NOT NULL,
  sort_key text COLLATE "C" NOT NULL
    CHECK (sort_key ~ '^[0-9A-Za-z]{1,128}$' AND right(sort_key, 1) <> '0'),
  type text NOT NULL CHECK (
    type IN (
      'h1',
      'h2',
      'h3',
      'paragraph',
      'bullet',
      'numbered',
      'callout',
      'code',
      'math',
      'divider',
      'audio_bookmark'
    )
  ),
  content_md text NOT NULL DEFAULT '',
  code_lang text CHECK (code_lang IS NULL OR char_length(code_lang) <= 40),
  callout_kind text CHECK (
    callout_kind IS NULL
    OR callout_kind IN ('definition', 'warning', 'exam_tip', 'note')
  ),
  audio_start_ms bigint NOT NULL DEFAULT 0 CHECK (audio_start_ms >= 0),
  audio_end_ms bigint NOT NULL DEFAULT 0 CHECK (audio_end_ms >= audio_start_ms),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'stable', 'retracted', 'user_locked')),
  superseded_by text CHECK (superseded_by IS NULL OR char_length(superseded_by) BETWEEN 1 AND 128),
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  updated_at bigint NOT NULL CHECK (updated_at >= 0),
  PRIMARY KEY (user_id, id),
  CONSTRAINT fk_note_blocks_lecture_tenant
    FOREIGN KEY (user_id, lecture_id)
    REFERENCES public.lectures (user_id, id)
    ON DELETE CASCADE
);

CREATE INDEX idx_note_blocks_lecture_order
  ON public.note_blocks (user_id, lecture_id, sort_key COLLATE "C", id COLLATE "C");

ALTER TABLE public.note_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.note_blocks FORCE ROW LEVEL SECURITY;

CREATE POLICY note_blocks_select_own ON public.note_blocks
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY note_blocks_insert_own ON public.note_blocks
  FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() = user_id
    AND COALESCE(current_setting('keyleaf.in_sync_rpc', true), '') = '1'
  );

CREATE POLICY note_blocks_update_own ON public.note_blocks
  FOR UPDATE TO authenticated
  USING (
    auth.uid() = user_id
    AND COALESCE(current_setting('keyleaf.in_sync_rpc', true), '') = '1'
  )
  WITH CHECK (
    auth.uid() = user_id
    AND COALESCE(current_setting('keyleaf.in_sync_rpc', true), '') = '1'
  );

-- Un-gated by keyleaf.in_sync_rpc so ON DELETE CASCADE from courses/lectures works under FORCE RLS.
CREATE POLICY note_blocks_delete_own ON public.note_blocks
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id);

-- ---------------------------------------------------------------------------
-- 4. Sync Ops (Append-Only Op-Log; client_op_id = HostLink intentId)
-- ---------------------------------------------------------------------------
CREATE TABLE public.sync_ops (
  server_seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  -- Client-supplied ops are capped at 128 chars in apply_sync_op; 160 chars accommodates
  -- server-synthesized 'rebalance:<128-char-lecture-id>:<epoch>' keys (up to 149 chars).
  client_op_id text NOT NULL CHECK (char_length(client_op_id) BETWEEN 1 AND 160),
  lecture_id text CHECK (lecture_id IS NULL OR lecture_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'),
  entity_type text NOT NULL CHECK (
    entity_type IN ('course', 'lecture', 'note_block', 'studio_preferences', 'rebalance')
  ),
  entity_id text NOT NULL CHECK (char_length(entity_id) BETWEEN 1 AND 128),
  op_kind text NOT NULL CHECK (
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
  actor text NOT NULL CHECK (actor IN ('user', 'ai_synthesis', 'system_rebalance')),
  base_revision integer CHECK (base_revision IS NULL OR base_revision >= 0),
  resulting_revision integer CHECK (resulting_revision IS NULL OR resulting_revision >= 1),
  rebalance_epoch integer CHECK (rebalance_epoch IS NULL OR rebalance_epoch >= 0),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sync_ops_user_client_op_unique UNIQUE (user_id, client_op_id),
  CONSTRAINT sync_ops_reserved_rebalance_prefix CHECK (
    (actor = 'system_rebalance' AND client_op_id LIKE 'rebalance:%')
    OR (actor <> 'system_rebalance' AND client_op_id NOT LIKE 'rebalance:%')
  )
);

CREATE INDEX idx_sync_ops_user_seq
  ON public.sync_ops (user_id, server_seq ASC);

CREATE INDEX idx_sync_ops_user_lecture_seq
  ON public.sync_ops (user_id, lecture_id, server_seq ASC)
  WHERE lecture_id IS NOT NULL;

ALTER TABLE public.sync_ops ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_ops FORCE ROW LEVEL SECURITY;

CREATE POLICY sync_ops_select_own ON public.sync_ops
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY sync_ops_insert_own ON public.sync_ops
  FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() = user_id
    AND COALESCE(current_setting('keyleaf.in_sync_rpc', true), '') = '1'
  );

-- Append-only enforcement: Op-Log rows are immutable once written (auth.uid() = user_id checked AND denied).
CREATE POLICY sync_ops_update_denied ON public.sync_ops
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id AND false)
  WITH CHECK (auth.uid() = user_id AND false);

CREATE POLICY sync_ops_delete_denied ON public.sync_ops
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id AND false);

-- ---------------------------------------------------------------------------
-- 5. Audio Objects (Tenant-Isolated R2 Metadata)
-- ---------------------------------------------------------------------------
CREATE TABLE public.audio_objects (
  user_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  lecture_id text NOT NULL CHECK (lecture_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'),
  r2_key text NOT NULL UNIQUE
    CHECK (r2_key = 'audio/' || user_id::text || '/' || lecture_id || '.ogg'),
  size_bytes bigint NOT NULL CHECK (size_bytes >= 28 AND size_bytes <= 268435456),
  sha256_hex text NOT NULL CHECK (sha256_hex ~ '^[0-9a-f]{64}$'),
  duration_ms bigint NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, lecture_id),
  CONSTRAINT fk_audio_objects_lecture_tenant
    FOREIGN KEY (user_id, lecture_id)
    REFERENCES public.lectures (user_id, id)
    ON DELETE CASCADE
);

ALTER TABLE public.audio_objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audio_objects FORCE ROW LEVEL SECURITY;

CREATE POLICY audio_objects_select_own ON public.audio_objects
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY audio_objects_insert_own ON public.audio_objects
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY audio_objects_update_own ON public.audio_objects
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY audio_objects_delete_own ON public.audio_objects
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id);

-- ---------------------------------------------------------------------------
-- 6. Studio Preferences (All 8 Non-Secret Fields from vault.schema.json)
-- ---------------------------------------------------------------------------
CREATE TABLE public.studio_preferences (
  user_id uuid PRIMARY KEY DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
  summary_style text NOT NULL DEFAULT 'auto'
    CHECK (summary_style IN ('auto', 'study', 'meeting', 'concise', 'custom')),
  custom_summary_prompt text NOT NULL DEFAULT ''
    CHECK (char_length(custom_summary_prompt) <= 600),
  final_review_depth text NOT NULL DEFAULT 'standard'
    CHECK (final_review_depth IN ('thorough', 'standard', 'off')),
  capture_pace text NOT NULL DEFAULT 'balanced'
    CHECK (capture_pace IN ('balanced', 'fast')),
  mic_sensitivity integer NOT NULL DEFAULT 50
    CHECK (mic_sensitivity >= 0 AND mic_sensitivity <= 100),
  noise_suppression boolean NOT NULL DEFAULT true,
  auto_record_meetings boolean NOT NULL DEFAULT false,
  save_local_audio_backup boolean NOT NULL DEFAULT true,
  updated_at bigint NOT NULL DEFAULT 0 CHECK (updated_at >= 0)
);

ALTER TABLE public.studio_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.studio_preferences FORCE ROW LEVEL SECURITY;

CREATE POLICY studio_preferences_select_own ON public.studio_preferences
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY studio_preferences_insert_own ON public.studio_preferences
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY studio_preferences_update_own ON public.studio_preferences
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY studio_preferences_delete_own ON public.studio_preferences
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id);

-- ---------------------------------------------------------------------------
-- 7. Least-Privilege Grants (Deny anon, Restrict sync_ops to Append-Only)
-- ---------------------------------------------------------------------------
REVOKE ALL ON public.courses, public.lectures, public.note_blocks, public.sync_ops, public.audio_objects, public.studio_preferences FROM PUBLIC;
REVOKE ALL ON public.courses, public.lectures, public.note_blocks, public.sync_ops, public.audio_objects, public.studio_preferences FROM anon;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.courses TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.lectures TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.note_blocks TO authenticated;
GRANT SELECT, INSERT ON public.sync_ops TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.audio_objects TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.studio_preferences TO authenticated;

COMMIT;
