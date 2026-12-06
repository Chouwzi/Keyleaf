# ADR-001: Replace Artificial File Line Ceilings With Import-Direction and Behavioral Seam Gates

- **Date:** 2026-12-06
- **Status:** Accepted (Implemented in Phase 1A.3)
- **Supersedes:** File line-ceiling rules in `AGENTS.md` §5, `web-canvas/AGENTS.md` §3, `docs/architecture/repo-map.md` §4, and `web-canvas/src/bridge-client/live-browser/liveStreamCoverage.test.ts:479-495`

## Context

`liveStreamCoverage.test.ts:479-495` enforces hard line-count ceilings via `fs.readFileSync(...).split(/\r?\n/).length` on `vite.config.ts` (`< 160`), `pcAiClient.ts` (`< 480`), `pcAiPipeline.ts` (`< 640`), `pcCoverageLedger.ts` (`< 260`), `pcLectureRefiner.ts` (`< 380`), `browserLiveAdapter.ts` (`< 645`), and `liveStreamCoverage.test.ts` (`< 500`).

A codebase-design audit of recent commit churn (`browserLiveAdapter.ts` at 638/645 lines, `pcAiPipeline.ts` at 621/640 lines) proved that these ceilings actively degrade architecture:
- Developers split cohesive modules at arbitrary line counts to stay under the ceiling, manufacturing **shallow** pass-throughs (`buildLiveUserContext` injecting callbacks to dodge circular imports) and single-line compressed imports.
- Unrelated responsibilities accumulate in overflow grab-bags (`pcMediaAndExport.ts` mixing block mutation, audio playback, and Markdown export; `pcContextOptimizer.ts` absorbing WAV coalescing).
- Inverted cross-seam imports creep in (`bridge-client/live-browser/` importing from `living-editor/`; `workspace-views/` importing internal helpers from `live-browser/`).
- Tests reach *past* module interfaces to assert on physical file length instead of behavior, violating **locality** and "the interface is the test surface."

## Decision

1. **Retire file-length assertions** in `liveStreamCoverage.test.ts:479-495` during Phase 1A.3 (Candidate 1) once `live-browser/` is consolidated into three **deep** domain modules (**Live Note Synthesis**, **Browser Audio & Media**, **Neutral Document/Visual Formatting**).
2. **Replace line ceilings with architectural seam gates** in Vitest / `scripts/verify.mjs`:
   - Enforce **import direction** (e.g., `bridge-client/` never imports `living-editor/` or `workspace-views/`; `workspace-views/` never reaches inside `bridge-client/live-browser/` internals).
   - Enforce **behavioral interface tests** through each deep module's interface ("replace, don't layer").
3. Update `AGENTS.md`, `web-canvas/AGENTS.md`, and `docs/architecture/repo-map.md` in lockstep when the test gate switches over in Phase 1A.3.

## Consequences

- **Positive:** Eliminates artificial file splitting on the repo's highest-churn subsystem; restores **locality** and **leverage** across `live-browser/`; gives 4 developers clear seam boundaries instead of line-count brinkmanship.
- **Negative / Mitigation:** Without line ceilings, an undisciplined PR could grow a god-file. Mitigated by code review against `/codebase-design` depth principles, strict `<= 25` files/PR vertical slices, and import-direction lint gates preventing cross-domain grab-bags.
