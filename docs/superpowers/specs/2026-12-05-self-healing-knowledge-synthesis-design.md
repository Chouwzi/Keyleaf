# Self-Healing Knowledge-First & Customizable 3-Pass Note Synthesis Design

**Date:** 2026-12-05  
**Scope:** End-to-end 3-pass AI note synthesis, user-customizable summary styles (presets + natural-language instructions + `Auto`), post-recording `high`/`medium` full-session master review, and GPU-accelerated live status animations.

## 1. Research Foundation (Why & How Effective AI Note-Taking Works)

Synthesis of modern human-in-the-loop note workflows (**Granola**, **Notion AI**, **Cornell Note-Taking System**, **Chain-of-Density**) and 2024–2025 **Multi-Pass Streaming Speech Summarization** research identifies three pillars for high-trust notes:

1. **Intent-Steerable Summary Modes (`Auto` + Structured Recipes + Natural-Language Instructions):**
   - A single static prompt fails across diverse audio: university lectures need **Cornell-style** conceptual hierarchies, derivations, and exam traps; team syncs need **Granola-style** decisions, owners, and deadlines; quiz/Q&A broadcasts need **Question $\to$ Verified Answer $\to$ Reasoning** synthesis without host filler; and power users often have session-specific goals best expressed in **natural language** (e.g., *"Chỉ tóm tắt câu hỏi, đáp án đúng và giải thích ngắn gọn, bỏ lời dẫn MC"*).
2. **Three-Pass Streaming-to-Global Self-Correction Architecture:**
   - **Pass 1 — Live Low-Latency Capture & Immediate Repair (`liveModel`, every `4–6s`):** Filters empty procedural transitions, completes cut-off `...` boundary sentences, and immediately updates obvious entity/term clarifications within `RECENT_BLOCKS`.
   - **Pass 2 — Non-Starving Rolling Window Consolidation (`consolidatorModel`, every `6` drafts concurrently during continuous speech + `6`-block `stable` lookback):** Merges fragmented multi-turn Q&A dialogues into structured knowledge blocks, injects `h2`/`h3` section headings, and fixes delayed phonetic misrecognitions (`mê-ca-nô...` $\to$ `Methadone`) across window boundaries via Compare-And-Swap (`expectedRevisions`).
   - **Pass 3 — Post-Session Global Master Review (`high`/`medium` reasoning model on `StopLecture`):** Once recording ends and final audio chunks finish draining, a stronger model (`-high` auto-upgraded from `-low`/`-medium` with automatic fallback to `consolidatorModel`) reviews the **entire session holistically** alongside a global session overview + `FactCoverageLedger` timeline to harmonize proper nouns from `00:00` to `End` (`Trung Đức` $\to$ `Trung Thực`), eliminate cross-session duplicates, recover missed facts, and enforce clean document-wide structure.
3. **Transparent Multi-Stage Visual Feedback (GPU-Only Motion):**
   - Users trust background AI edits when they can clearly see *when* the app is organizing recent notes vs finishing audio vs reviewing the full session, using calm, non-blocking, GPU-composited (`transform`/`opacity`) status indicators.

## 2. Goals, Non-Goals & Anti-Goals

- **Goals:**
  - Support 5 user-selectable `NoteSummaryStyle` modes (`auto`, `study`, `meeting`, `concise`, `custom`) + free-form natural-language `customSummaryPrompt` persisted in Studio Preferences and accessible directly from both the Studio panel/controls and Settings.
  - Eliminate Pass-2 starvation during continuous audio and enable `6`-block `stable` lookback editing.
  - Run Pass-3 Full-Session Master Review automatically on `StopLecture` (configurable `FinalReviewDepth`: `thorough` [auto `-high` upgrade + fallback], `standard` [`consolidatorModel`], or `off`), plus on manual `Polish Notes`.
  - Expose live `RefinementStatus` (`idle` | `refining_window` | `finishing_audio` | `deep_review` | `completed`) across `TransportPort` $\to$ `NativeBridge` $\to$ `WorkspaceShell` (`RefinementStatusBanner`, `LectureHeader`, `DesktopStudioRail`) with GPU-only animations.
- **Non-Goals:**
  - Modifying `web-canvas/src/bridge-client/types.ts` (`0` wire-contract changes).
- **Anti-Goals:**
  - Never overwrite `user_locked` blocks.
  - Never use banned technical jargon (`ux-rules.ts`), emojis, CSS gradients, native `<select>`, or layout-property animations (`width`/`height`/`top`/`left`).

## 3. Component Architecture

1. **`pcPromptRecipes.ts` (New focused module, `< 240` lines):**
   - Types & storage reader for `NoteSummaryStyle`, `FinalReviewDepth`, `NoteCapturePreferences`.
   - `resolveMasterReviewModel(settings, depth)` upgrading `-low`/`-medium` suffixes to `-high` when `depth === 'thorough'`, with fallback to `consolidatorModel`.
   - Research-backed prompt builders: `buildLiveSystemPrompt`, `buildConsolidationSystemPrompt`, and `buildMasterReviewSystemPrompt`.
2. **`pcAiClient.ts` (`< 480` lines):**
   - Extend `consolidateDrafts` with optional `modelOverride?: { primary: string; fallback: string }` so `-high` automatically retries with `fallback` on HTTP `400`/`404` model-not-found responses.
3. **`pcAiPipeline.ts` (`< 640` lines):**
   - Re-export prompt builders from `pcPromptRecipes.ts`; upgrade `isBoundaryOverlapContinuation` to fuse multi-line blocks ending in `...`/`…` when the next chunk completes that trailing clause.
4. **`pcLectureRefiner.ts` (`< 380` lines):**
   - Upgrade `runWindowedConsolidation` with `lookbackStableCount` (`6` preceding `stable` blocks included in editable slice + CAS map) and preference-aware prompts.
   - Add `runFullSessionMasterReview(lectureId, cb, prefs)` for holistic post-session review with global session entity/heading summary and progress callbacks.
5. **`transport.ts`, `browserLiveAdapter.ts` (`< 645` lines), `nativeBridge.ts`:**
   - Add `RefinementPhase` & `RefinementStatus` on `transport.ts` + `subscribeRefinementStatus` / `getRefinementStatus` on `TransportPort` & `NativeBridge`.
   - Wire non-starving periodic Pass-2 (`>= 6` drafts during continuous audio) and Pass-3 Full-Session Master Review on `StopLecture` & `polishLecture` in `BrowserLiveAdapter`.
6. **`useStudioPreferences.ts`, `RefinementStatusBanner.tsx` (New), `DesktopStudioRail.tsx`, `MobileStudioControlsSheet.tsx`, `SettingsDialog.tsx`, `LectureHeader.tsx`, `WorkspaceShell.tsx`, `tokens.css`:**
   - Persist `summaryStyle`, `customSummaryPrompt`, and `finalReviewDepth`.
   - Quick **Note style** selector + natural-language **Your instructions** box in `DesktopStudioRail`, `MobileStudioControlsSheet`, and `SettingsDialog`.
   - GPU-composited `.vn-refine-bar` & `.vn-refine-pulse` animations in `tokens.css` + `RefinementStatusBanner` above the editor canvas and status labels in `LectureHeader` / `DesktopStudioRail`.
