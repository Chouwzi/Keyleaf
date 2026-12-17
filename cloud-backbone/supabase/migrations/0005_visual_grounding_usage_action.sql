-- Keyleaf Cloud Backbone — Supabase Postgres Migration 0005
-- Idempotent migration extending public.usage_events action CHECK constraint
-- to allow 'visual_grounding' alongside all 7 existing usage action values.
--
-- Security Invariants:
--   1. Existing ENABLE + FORCE ROW LEVEL SECURITY and deny-write policies on public.usage_events remain intact.
--   2. Zero SECURITY DEFINER functions and zero privilege grants added.
--   3. Safe to re-run idempotently via DROP CONSTRAINT IF EXISTS.

BEGIN;

ALTER TABLE public.usage_events
  DROP CONSTRAINT IF EXISTS usage_events_action_check;

ALTER TABLE public.usage_events
  ADD CONSTRAINT usage_events_action_check
  CHECK (
    action IN (
      'chunk_synthesis',
      'ask',
      'polish',
      'rebuild',
      'visual_grounding',
      'sync',
      'audio_upload',
      'byok_session'
    )
  ) NOT VALID;

ALTER TABLE public.usage_events
  VALIDATE CONSTRAINT usage_events_action_check;

COMMIT;
