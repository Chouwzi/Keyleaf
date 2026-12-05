# Self-Healing 3-Pass Note Synthesis, Custom Styles & Review Status Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans with superpowers:test-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade VoiceNote into a 3-pass self-healing notebook with user-selectable summary styles (`Auto`, presets, and natural-language custom instructions), non-starving rolling lookback consolidation, post-recording `high`/`medium` full-session master review, and GPU-accelerated live refinement status animations.

**Architecture:** Extract research-backed prompt recipes and model-tier resolution into `pcPromptRecipes.ts`, upgrade `pcAiPipeline.ts` and `pcLectureRefiner.ts` for boundary-ellipsis fusion, 6-block `stable` lookback self-correction, and post-session holistic master review, and surface live `RefinementStatus` + style controls across `BrowserLiveAdapter`, `NativeBridge`, and Studio UI views.

**Architecture Diagram:**

```mermaid
graph TD
    subgraph "Studio UI & Preferences"
        UP["useStudioPreferences.ts<br/>summaryStyle, customSummaryPrompt, finalReviewDepth"] --> PR["pcPromptRecipes.ts"]
        RS["RefinementStatusBanner.tsx & Studio Views"]
    end
    subgraph "3-Pass Live Browser Engine"
        PR --> P1["pcAiPipeline.ts<br/>Pass-1 Self-Healing + Ellipsis Fusion"]
        PR --> P2["pcLectureRefiner.ts<br/>Pass-2 Lookback + Pass-3 High Master Review"]
        C["pcAiClient.ts<br/>Primary -high + Fallback Model"] --> P2
        P1 --> A["browserLiveAdapter.ts<br/>Concurrent Scheduler + Status Emitter"]
        P2 --> A
    end
    A --> NB["nativeBridge.ts<br/>refinementStatus Snapshot"] --> RS
```

**Tech Stack:** TypeScript 5.9, React 19, Tailwind CSS 4, TipTap 3, Vitest 5 + HappyDOM

**Spec:** [2026-12-05-self-healing-knowledge-synthesis-design.md](file:///e:/Projects/VoiceNote/docs/superpowers/specs/2026-12-05-self-healing-knowledge-synthesis-design.md)

## Global Constraints

- `0` edits to [types.ts](file:///e:/Projects/VoiceNote/web-canvas/src/bridge-client/types.ts).
- Module line ceilings enforced by `liveStreamCoverage.test.ts`: `vite.config.ts < 160`, `pcAiClient.ts < 480`, `pcAiPipeline.ts < 640`, `pcCoverageLedger.ts < 260`, `pcLectureRefiner.ts < 380`, `browserLiveAdapter.ts < 645`.
- Zero emojis (`BANNED_EMOJI_REGEX`), zero banned jargon (`ux-rules.ts` — never use `Prompt`, `Model`, `Chunk`, `Batch`, `Draft`, `Stable`, `Consolidator`, `Token`, `Markdown`, `LaTeX`, `JSON` in UI copy), zero gradients, zero native `<select>`, and zero layout-property animations (`transform` and `opacity` only, disabled under `prefers-reduced-motion: reduce`).
- Mandatory backward-compatible substrings in prompts: `buildLiveSystemPrompt` contains `'conversational'`, `'action item'`, `'decision'`, `'640'`, `'machine learning'`, and never `'non-lecture chatter'`; `buildConsolidationSystemPrompt` contains `'action item'` and `'transcript_window'`.

## Review Focus

- Custom natural-language instructions containing quotes, newlines, or Vietnamese diacritics must be sanitized/trimmed and capped (`<= 600` chars) without breaking JSON output format rules.
- When `finalReviewDepth === 'thorough'` upgrades `gemini-4-hydrogen-medium` to `gemini-4-hydrogen-high`, an upstream `404` or `400` model-not-found error must seamlessly retry with `gemini-4-hydrogen-medium` rather than failing the review.
- `user_locked` blocks edited by the user must never be modified or retracted by Pass-1, Pass-2 lookback, or Pass-3 full-session master review.
- Continuous audio (`chunkQueue.length > 0`) must trigger Pass-2 rolling consolidation once `>= 6` mutable drafts accumulate without blocking `drainChunkQueue` or violating `studioQuality.test.ts` (`3` drafts waits for idle silence).
- Multi-line `bullet` blocks ending in `...` or `…` on their final line must merge cleanly with the completed clause in the next chunk instead of appending a duplicate `"Tiếp lời..."` block.

---

### Task 1: Prompt Recipes, Model-Tier Upgrade & Boundary-Ellipsis Fusion

**Files:**
- Create: `web-canvas/src/bridge-client/live-browser/pcPromptRecipes.ts`
- Modify: `web-canvas/src/bridge-client/live-browser/pcAiClient.ts`
- Modify: `web-canvas/src/bridge-client/live-browser/pcAiPipeline.ts`
- Test: `web-canvas/src/bridge-client/live-browser/selfHealingSynthesis.test.ts`

**Interfaces:**
- Produces:
  - `NoteSummaryStyle = 'auto' | 'study' | 'meeting' | 'concise' | 'custom'`
  - `FinalReviewDepth = 'thorough' | 'standard' | 'off'`
  - `NoteCapturePreferences { summaryStyle: NoteSummaryStyle; customSummaryPrompt: string; finalReviewDepth: FinalReviewDepth }`
  - `readStoredNotePreferences(storage?: Storage | null): NoteCapturePreferences`
  - `resolveMasterReviewModel(settings: AppSettings, depth: FinalReviewDepth): { primary: string; fallback: string }`
  - `buildLiveSystemPrompt(glossaryHint: string, prefs?: Partial<NoteCapturePreferences>): string`
  - `buildConsolidationSystemPrompt(glossaryHint: string, prefs?: Partial<NoteCapturePreferences>): string`
  - `buildMasterReviewSystemPrompt(glossaryHint: string, prefs?: Partial<NoteCapturePreferences>): string`
  - `PcAiClientLike.consolidateDrafts(settings, systemPrompt, draftsJson, modelOverride?: { primary: string; fallback: string })`

- [ ] **Step 1: Write failing tests in `selfHealingSynthesis.test.ts` for styles, custom instructions, `-high` model upgrade + 404 fallback, and multi-line `...` ellipsis continuation fusion**
- [ ] **Step 2: Run Vitest on `selfHealingSynthesis.test.ts` and verify RED failure**
- [ ] **Step 3: Implement `pcPromptRecipes.ts`, update `pcAiClient.ts` fallback, and upgrade `isBoundaryOverlapContinuation` + re-exports in `pcAiPipeline.ts`**
- [ ] **Step 4: Run Vitest on `selfHealingSynthesis.test.ts`, `liveStreamCoverage.test.ts`, `studioQuality.test.ts` and verify GREEN**

---

### Task 2: Non-Starving Rolling Lookback Consolidation, Post-Session Master Review & Live Refinement Status

**Files:**
- Modify: `web-canvas/src/bridge-client/transport.ts`
- Modify: `web-canvas/src/bridge-client/live-browser/pcLectureRefiner.ts`
- Modify: `web-canvas/src/bridge-client/live-browser/browserLiveAdapter.ts`
- Modify: `web-canvas/src/bridge-client/nativeBridge.ts`
- Test: `web-canvas/src/bridge-client/live-browser/selfHealingSynthesis.test.ts`

**Interfaces:**
- Consumes: Task 1 `pcPromptRecipes.ts` & `PcAiClientLike.consolidateDrafts`
- Produces:
  - `RefinementPhase = 'idle' | 'refining_window' | 'finishing_audio' | 'deep_review' | 'completed'`
  - `RefinementStatus { lectureId: string | null; phase: RefinementPhase; label: string; progress: number }`
  - `runFullSessionMasterReview(lectureId: string, cb: RefinerCallbacks, prefs?: Partial<NoteCapturePreferences>): Promise<number>`
  - `BridgeState.refinementStatus: RefinementStatus`

- [ ] **Step 1: Append failing tests in `selfHealingSynthesis.test.ts` for (a) non-starving Pass-2 firing at 6 drafts while `chunkQueue` is active, (b) 6-block `stable` lookback fixing earlier `"mê-ca-nô..."` -> `"Methadone"`, and (c) `StopLecture` running Pass-3 `-high` full-session master review with `finishing_audio` -> `deep_review` -> `completed` status transitions while protecting `user_locked` blocks**
- [ ] **Step 2: Run Vitest on `selfHealingSynthesis.test.ts` and verify RED failure**
- [ ] **Step 3: Implement `transport.ts`, `pcLectureRefiner.ts`, `browserLiveAdapter.ts`, and `nativeBridge.ts` updates within strict line budgets**
- [ ] **Step 4: Run all `live-browser` + `nativeBridge` Vitest suites and verify GREEN**

---

### Task 3: Studio UI Note Style Selector, Natural-Language Instructions & GPU Refinement Status Banner

**Files:**
- Modify: `web-canvas/src/styles/tokens.css`
- Modify: `web-canvas/src/workspace-views/useStudioPreferences.ts`
- Create: `web-canvas/src/workspace-views/RefinementStatusBanner.tsx`
- Modify: `web-canvas/src/workspace-views/DesktopStudioRail.tsx`
- Modify: `web-canvas/src/workspace-views/MobileStudioControlsSheet.tsx`
- Modify: `web-canvas/src/workspace-views/SettingsDialog.tsx`
- Modify: `web-canvas/src/workspace-views/LectureHeader.tsx`
- Modify: `web-canvas/src/workspace-views/WorkspaceShell.tsx`
- Test: `web-canvas/src/workspace-views/noteStyleAndReviewUi.dom.test.tsx`

**Interfaces:**
- Consumes: Task 1 `NoteSummaryStyle` / `FinalReviewDepth` & Task 2 `BridgeState.refinementStatus`

- [ ] **Step 1: Write failing DOM test `noteStyleAndReviewUi.dom.test.tsx` verifying Note Style selection (`Auto`, `Study guide`, `Decisions & actions`, `Executive brief`, `Custom instructions`), natural-language `Your instructions` persistence, `Final note review` depth in Settings, and live `RefinementStatusBanner` rendering during `deep_review` -> `completed` with zero UX jargon/emoji violations**
- [ ] **Step 2: Run Vitest on `noteStyleAndReviewUi.dom.test.tsx` and verify RED failure**
- [ ] **Step 3: Implement `tokens.css` GPU keyframes, `useStudioPreferences.ts`, `RefinementStatusBanner.tsx`, and wire into `DesktopStudioRail.tsx`, `MobileStudioControlsSheet.tsx`, `SettingsDialog.tsx`, `LectureHeader.tsx`, and `WorkspaceShell.tsx`**
- [ ] **Step 4: Run full `typecheck`, `vite build`, `uxAudit.test.ts`, and all Vitest suites + live `:8045` Olympia verification (`gemini-4-hydrogen-high`) and verify 100% GREEN**
