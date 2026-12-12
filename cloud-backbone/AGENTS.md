---
description: Scoped Agent Rules for Keyleaf cloud-backbone (Supabase Postgres RLS, Op-Log Sync, Cloudflare Workers Paid NoteSynthesisModule & R2 Audio)
---

# Keyleaf `cloud-backbone/` — Agent Guide

Read root `AGENTS.md`, `docs/adr/ADR-003-hosted-note-synthesis-and-server-rebalance.md`, and `docs/superpowers/specs/2026-12-06-multi-platform-architecture-design.md` (Sections 4.3, 5.1, 5.2) before editing files in `cloud-backbone/`.

## Toolchain & Canonical Commands
- Runtime & test runner: **Bun** (`bun test`) with **zero runtime dependencies** (pure Web-Standard TypeScript targeting Cloudflare Workers Paid `cpu_ms = 30000`).
- From `cloud-backbone/`:
  - `bun test` (runs auth, Op-Log sync, R2 audio, `NoteSynthesisModule`, HTTP router, and SQL migration static-verification suites)
  - `tsc -p tsconfig.json --noEmit` (strict TypeScript typecheck)
- From repository root:
  - `node scripts/verify.mjs --harness --check-gitflow`

## Architecture Layout
- `supabase/migrations/0001_keyleaf_core_schema.sql`: Core multi-tenant tables (`courses`, `lectures`, `note_blocks`, `sync_ops`, `audio_objects`, `studio_preferences`), composite tenant-scoped foreign keys, base-62 `sort_key` constraints (`COLLATE "C"`), and `ENABLE` + `FORCE ROW LEVEL SECURITY` policies.
- `supabase/migrations/0002_op_log_cas_and_rebalance.sql`: `SECURITY INVOKER` PL/pgSQL RPCs `apply_sync_op(...)` (idempotent `client_op_id`, single-source `user_locked` CAS, base-62 validation) and `rebalance_lecture_sort_keys(p_lecture_id)` (`pg_advisory_xact_lock`, server-only `FractionalIndex` rebalance, `rebalance_epoch` bump, Op-Log recording).
- `worker/wrangler.jsonc` & `worker/.dev.vars.example`: Cloudflare Workers Paid configuration (`R2_AUDIO` binding, `limits.cpu_ms = 30000`, non-secret vars only).
- `worker/src/auth.ts`: Web Crypto `SubtleCrypto` JWT verifier (`ES256`/`RS256` JWKS, strict `alg`/`iss`/`aud`/`exp`/`nbf`/`sub` validation).
- `worker/src/fractionalIndex.ts`: Server-authoritative base-62 `FractionalIndex` (`0-9A-Za-z`, `MID_CHAR = 'V'`, server-only `rebalanceKeys`).
- `worker/src/opLogSync.ts`: `OpLogSyncEngine` mirroring SQL Op-Log idempotency, `user_locked` CAS, and server-only rebalance semantics.
- `worker/src/r2Audio.ts`: Tenant-isolated R2 `OggS` audio upload (`PUT /v1/audio/:lectureId`) and HTTP `Range` (`206 Partial Content` / `416`) streaming download (`GET /v1/audio/:lectureId`).
- `worker/src/noteSynthesis.ts`: Hosted `NoteSynthesisModule` (`chunk_synthesis`, `ask`, `polish`, `rebuild`), native `audio/ogg` passthrough vs WAV-only OpenAI Chat Completions `input_audio` routing, `user_locked` mutation exclusion, and strict HTTPS allowlist SSRF guard.
- `worker/src/index.ts`: Cloudflare Worker `fetch` entrypoint wiring auth middleware, strict CORS allowlist, streaming body caps, and jargon-free error responses.

## Non-Negotiable Security & Correctness Invariants
1. **Strict RLS Everywhere:** Every table in `supabase/migrations/` MUST declare both `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` with explicit per-operation policies scoped to `auth.uid() = user_id` (and immutable append-only policies on `sync_ops`). All RPCs MUST be `SECURITY INVOKER` with `SET search_path = pg_catalog, public`.
2. **Zero-Trust Auth:** Never accept `alg: "none"`, symmetric HMAC algorithms (`HS*`), expired tokens, wrong `iss`/`aud`, missing/non-UUID `sub`, or unverified claims.
3. **Server-Only Rebalance & `user_locked` CAS (ADR-003):** Clients never run offline full-lecture rebalance. AI/synthesis operations MUST return `CONFLICT` instead of overwriting `user_locked` blocks.
4. **R2 Tenant Isolation & Audio Hygiene:** Derive object keys strictly from verified JWT `sub` + regex-validated `lectureId` (`audio/<userId>/<lectureId>.ogg`). Reject path traversal, non-`OggS` uploads, and oversized payloads.
5. **SSRF Defense-in-Depth:** Validate every upstream AI/JWKS URL against an explicit `https://` public hostname allowlist, reject loopback/private/link-local/metadata hosts and URL credentials, and disable HTTP redirects (`redirect: 'error'`).
6. **Zero Committed Secrets & Plain-Language Errors:** Never commit `.dev.vars`, `.env`, private keys, or live tokens. User-facing error strings MUST contain zero emojis and zero banned jargon from `contracts/lexicon/ux-rules.json`.
