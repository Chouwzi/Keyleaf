# ADR-003: Consolidate Hosted `NoteSynthesisModule` on Cloudflare Worker and Enforce Server-Only `FractionalIndex.rebalance()`

- **Date:** 2026-12-06
- **Status:** Accepted (Clients enforce rebalance rule in Phase 1B sync; Hosted Worker ships in Phase 1B)
- **Affects:** `android-app/ai-pipeline/`, `web-canvas/src/bridge-client/live-browser/`, future Cloudflare Worker AI Gateway & Supabase Postgres sync

## Context

Auditing the actual repository revealed two severe cross-platform locality and correctness hazards:
1. **1,391 LOC of Volatile Heuristic Duplication:** On Android, `AntiFlickerGatekeeper.kt` alone is **806 LOC** (LaTeX parser, Big-O/operator invariants, Vietnamese/English polarity rules, Jaccard similarity, code-tail merge) and `JsonRepairParser.kt` is **585 LOC**, alongside `PatchApplier.kt` (363 LOC) and `FractionalIndex.kt` (95 LOC). Meanwhile `web-canvas/src/bridge-client/live-browser/` has already diverged with `pcContextOptimizer.ts` (`b1..b8` aliases, visual stubbing), `pcPromptRecipes.ts`, `pcCoverageLedger.ts`, `pcLectureRefiner.ts` (364 LOC), and `pcTutorChat.ts` (1,089 LOC). Re-implementing and synchronizing ~2,800+ LOC of prompt/repair/gatekeeper/Q&A logic across Kotlin, TypeScript, Rust, and Swift is unsustainable for a 4-developer team.
2. **Catastrophic Offline Sync Collision in `FractionalIndex.rebalance()`:** `PatchApplier.kt:321-333` calls `FractionalIndex.rebalance()` locally whenever a block's base-62 key hits 32 characters, rewriting the `sortKey` of *every* active block in the lecture. Under offline-first multi-device Op-Log sync, an offline client rebalancing sort keys will collide destructively with concurrent inserts from another device.
3. **Upstream Audio Codec Asymmetry:** OpenAI Chat Completions `input_audio` accepts only `wav` and `mp3` (rejecting `ogg`), whereas Google Gemini and OpenAI `/v1/audio/transcriptions` accept `audio/ogg` natively.

## Decision

1. **One Deep Hosted `NoteSynthesisModule` (Cloudflare Workers Paid, 30s CPU):**
   - In hosted mode (default across all 5 surfaces), consolidate `ContextBuilder + Prompt + JsonRepairParser + AntiFlickerGatekeeper + LectureQa + Polish/Rebuild` into **one deep module** on the Cloudflare Worker AI Gateway, streaming validated `SanitizedBlockMutation[]` + verbatim transcript over SSE.
   - All 5 clients record, store, and upload canonical **RFC 7845 Ogg/Opus** (`16 kHz mono`, `22 kbps VBR`, `20 ms`, `DTX=0`). The Worker routes `audio/ogg` natively to Gemini and OpenAI `/v1/audio/transcriptions`, performing WASM Opus->WAV decoding only when targeting strict OpenAI Chat Completions `input_audio`.
2. **Thin Deterministic Client Commit Layer (~458 LOC):**
   - Every client executes **only** deterministic `PatchApplier` CAS (enforcing live local `user_locked` + `revision` invariants at SQLite commit time so in-flight AI chunks never overwrite concurrent user edits) and base-62 `FractionalIndex` (`0-9A-Za-z`, `MID_CHAR='V'`), verified across languages by `contracts/conformance/*.json`.
3. **Pragmatic BYOK Boundary (No 5-Copy Trap):**
   - Android retains its existing tested Kotlin `:ai-pipeline` strictly behind an isolated BYOK adapter; Web uses its deepened TS synthesis module (ADR-001) for local dev/BYOK.
   - Windows (Rust), macOS (Rust), and iOS (Swift) **do NOT port** 1,391 LOC of legacy regex/LaTeX repair — BYOK on those platforms uses strict structured-output JSON schema (`response_format: json_schema`) or an opt-in zero-logging stateless Worker pass-through.
4. **Server-Only `FractionalIndex.rebalance()`:**
   - Forbid local offline full-lecture `rebalance()` across all clients once sync activates. Widen client local soft key headroom from `32` to `128` base-62 characters (tolerating >100 consecutive midpoint insertions in the same gap).
   - **Only authoritative Supabase Postgres** emits a serialized `RebalanceLectureKeys` `SyncOp` (incrementing `server_seq`) during online sync when server keys exceed 48 characters.

## Consequences

- **Positive:** Eliminates 4x maintenance of the highest-churn AI heuristics; guarantees zero offline sort-key collision on sync; preserves 100% local `user_locked` protection during live recording and offline editing; saves ~90% client upload bandwidth over WAV.
- **Negative / Mitigation:** Hosted mode depends on Cloudflare Workers Paid (\$5/mo) for 30s CPU headroom. Mitigated by routing standard STT to native `ogg` endpoints (zero transcode CPU) and preserving BYOK / offline recording with deferred outbox sync.
