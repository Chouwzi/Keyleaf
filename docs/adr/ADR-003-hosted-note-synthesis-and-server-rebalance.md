# ADR-003: Consolidate Hosted `NoteSynthesisModule` on Cloudflare Worker and Enforce Server-Only `FractionalIndex.rebalance()`

- **Date:** 2026-12-06
- **Status:** Accepted (Web `FractionalIndex` Widened to `128` in Phase 1A.3; Android `32`-Char Rebalance Removal & Hosted Worker Pending Phase 1B)
- **Affects:** `android-app/ai-pipeline/`, `android-app/notebook-store/`, `web-canvas/src/bridge-client/live-browser/`, `web-canvas/src/shared/fractionalIndex.ts`, future Cloudflare Worker AI Gateway & Supabase Postgres sync

## Context

Auditing the repository revealed two severe cross-platform locality and correctness hazards:
1. **Volatile AI Heuristic Duplication Across Platforms:** On Android, complex synthesis heuristics span `android-app/ai-pipeline/src/main/kotlin/com/keyleaf/aipipeline/AntiFlickerGatekeeper.kt` (LaTeX parser, Big-O/operator invariants, Vietnamese/English polarity rules, Jaccard similarity, code-tail merge) and `android-app/ai-pipeline/src/main/kotlin/com/keyleaf/aipipeline/JsonRepairParser.kt`, alongside commit/ordering logic in `android-app/notebook-store/src/main/kotlin/com/keyleaf/store/logic/PatchApplier.kt` and `android-app/notebook-store/src/main/kotlin/com/keyleaf/store/logic/FractionalIndex.kt`. Meanwhile, `web-canvas/src/bridge-client/live-browser/` consolidated its parallel TypeScript heuristics under ADR-001 into `web-canvas/src/bridge-client/live-browser/pcAiPipeline.ts` (context compaction, prompt recipes, coverage ledger, and lecture refinement) alongside `web-canvas/src/bridge-client/live-browser/pcTutorChat.ts`. Re-implementing and synchronizing thousands of lines of prompt/repair/gatekeeper/Q&A logic across Kotlin, TypeScript, Rust, and Swift is unsustainable for a 4-developer team.
2. **Offline Sync Collision Hazard in Android `FractionalIndex.rebalance()`:** While Web has already widened its local soft key headroom to `128` characters in `web-canvas/src/shared/fractionalIndex.ts`, Android `android-app/notebook-store/src/main/kotlin/com/keyleaf/store/logic/FractionalIndex.kt` still uses a `32`-character threshold and `android-app/notebook-store/src/main/kotlin/com/keyleaf/store/logic/PatchApplier.kt` still invokes local `rebalance()` across every active block in the lecture. Under offline-first multi-device Op-Log sync (Phase 1B), an offline client rebalancing sort keys locally would collide destructively with concurrent inserts from another device.
3. **Upstream Audio Codec Asymmetry:** OpenAI Chat Completions `input_audio` accepts only `wav` and `mp3` (rejecting `ogg`), whereas Google Gemini and OpenAI `/v1/audio/transcriptions` accept `audio/ogg` natively.

## Decision

1. **One Deep Hosted `NoteSynthesisModule` (Cloudflare Workers Paid, 30s CPU — Phase 1B):**
   - Keyleaf's target product architecture is **Client-Server** with hosted `NoteSynthesisModule` as the default zero-setup path across all 5 surfaces, defaulting to **`gemini-flash-lite-latest`** across both hosted server (`cloud-backbone/worker/src/noteSynthesis.ts`) and optional BYOK clients.
   - Consolidate `ContextBuilder + Prompt + JsonRepairParser + AntiFlickerGatekeeper + LectureQa + Polish/Rebuild` into **one deep module** on the Cloudflare Worker AI Gateway, streaming validated `SanitizedBlockMutation[]` + verbatim transcript over SSE.
   - All 5 clients record, store, and upload canonical **RFC 7845 Ogg/Opus** (`16 kHz mono`, `22 kbps VBR`, `20 ms`, `DTX=0`). The Worker routes `audio/ogg` natively to Gemini and OpenAI `/v1/audio/transcriptions`, performing WASM Opus->WAV decoding only when targeting strict OpenAI Chat Completions `input_audio`.
2. **Thin Deterministic Client Commit Layer:**
   - Every client executes **only** deterministic `PatchApplier` CAS (enforcing live local `user_locked` + `revision` invariants at SQLite commit time so in-flight AI chunks never overwrite concurrent user edits) and base-62 `FractionalIndex` (`0-9A-Za-z`, `MID_CHAR='V'`), verified across languages by planned Phase 1B conformance fixtures under contracts/conformance (current v1/v2 golden fixtures live in `contracts/golden-vectors/`).
3. **Permanent Optional Free BYOK Boundary (No 5-Copy Trap):**
   - Users who prefer not to use or pay for the hosted Keyleaf server can always attach their own personal AI API key and endpoint directly in Settings (`byokMode`, also defaulting to `gemini-flash-lite-latest`) to use Keyleaf without server fees.
   - Android retains its existing tested Kotlin `android-app/ai-pipeline/` strictly behind an isolated BYOK adapter; Web uses its deepened TS synthesis module (`web-canvas/src/bridge-client/live-browser/pcAiPipeline.ts`, ADR-001) for local/BYOK mode.
   - Windows (Rust), macOS (Rust), and iOS (Swift) **do NOT port** legacy regex/LaTeX repair heuristics — BYOK on those platforms uses strict structured-output JSON schema (`response_format: json_schema`) or an opt-in zero-logging stateless Worker pass-through.
4. **Server-Only `FractionalIndex.rebalance()`:**
   - Forbid local offline full-lecture `rebalance()` across all clients once sync activates. Web `web-canvas/src/shared/fractionalIndex.ts` already enforces the `128`-character local headroom; Android (`android-app/notebook-store/src/main/kotlin/com/keyleaf/store/logic/FractionalIndex.kt` and `android-app/notebook-store/src/main/kotlin/com/keyleaf/store/logic/PatchApplier.kt`) migrates from `32` to `128` and removes local rebalance in Phase 1B.
   - **Only authoritative Supabase Postgres** emits a serialized `RebalanceLectureKeys` `SyncOp` (incrementing `server_seq`) during online sync when server keys exceed 48 characters.

## Consequences

- **Positive:** Eliminates 4x maintenance of the highest-churn AI heuristics; guarantees zero offline sort-key collision on sync; preserves 100% local `user_locked` protection during live recording and offline editing; saves ~90% client upload bandwidth over WAV.
- **Negative / Mitigation:** Hosted mode depends on Cloudflare Workers Paid (\$5/mo) for 30s CPU headroom. Mitigated by routing standard STT to native `ogg` endpoints (zero transcode CPU) and preserving BYOK / offline recording with deferred outbox sync.
