---
description: Scoped Agent Rules for Keyleaf web-canvas (React 19, TipTap 3, Vite 8, Bun, Vitest)
---

# Keyleaf `web-canvas/` — Agent Guide

Read root `AGENTS.md` first. These rules apply to every change inside `web-canvas/`.

## Toolchain & Canonical Commands
- Package manager & runner: **Bun** (`web-canvas/bun.lock` is authoritative; do NOT add `package-lock.json` or `yarn.lock`).
- From `web-canvas/`:
  - `bun run typecheck` (`tsc --noEmit && tsc -p tsconfig.node.json --noEmit`)
  - `bun run test` (Vitest unit + DOM + UX audit + ADR-001 import-direction and behavioral seam gates)
  - `bun run build` (builds into `android-app/app/src/main/assets/web/` and mirrors to `web-canvas/dist/`)
  - `bun run test:e2e` (Playwright browser suite in `web-canvas/e2e/`)

## Architecture Boundaries
- `src/bridge-client/`: Transport, mock adapter, native Android bridge, and `live-browser/` PC live pipeline.
- `src/living-editor/`: TipTap/ProseMirror editor, extensions, math/code/visual renderers, scroll anchor, diff motion.
- `src/ui-primitives/`: Reusable accessible primitives (`CustomSlider`, `Icon`, `KeyleafLogo`, etc.).
- `src/workspace-views/`: Page-level workspace shell, top course strip, studio rail, Q&A assistant, settings dialog.
- `src/shared/`: Neutral document/visual formatting, GFM table parsing, fractional indexing, highlight vocabulary, and viewport helpers shared cleanly across layers.
- `src/styles/`: Runtime design tokens (`tokens.css`, documented in `docs/design/DESIGN.md`) and editor styles (`editor.css`).

## Hard Invariants (CI-Enforced)
1. **Wire Contract:** `src/bridge-client/types.ts` mirrors Kotlin DTOs in `android-app/core-model/`. Do not modify its schema unless explicitly asked and paired with Android updates and `contracts/` parity checks.
2. **UX Audit (`src/workspace-views/uxAudit.test.ts` + `contracts/lexicon/ux-rules.json`):**
   - Scans `src/workspace-views/`, `src/living-editor/`, `src/ui-primitives/`, `src/shared/`, `src/App.tsx`, and `web-canvas/index.html`.
   - Zero emojis anywhere in UI components/copy.
   - Zero native `<select>`, `<input type="checkbox">`, `<input type="range">`, or `window.alert/confirm/prompt`.
   - Zero banned internal engineering jargon in visible UI labels (`VAD`, `Silero`, `TipTap`, `ProseMirror`, `NodeView`, `System Prompt`, `Context Window`, `Latency`, `Base URL`, `API Key`, `JSON`, etc.).
   - Keep `@media (prefers-reduced-motion: reduce)` intact for every animation and keep compact prose/inputs `>= 16px` (`web-canvas/e2e/webkit-guardrails.spec.ts`).
3. **Architectural Seam Gates (`src/bridge-client/live-browser/liveStreamCoverage.test.ts`, ADR-001):**
   - Enforces import-direction and behavioral seam gates (`docs/adr/ADR-001-replace-line-ceilings-with-seam-gates.md`) instead of artificial file line ceilings.
   - `src/bridge-client/` never imports `living-editor/` or `workspace-views/`; `src/workspace-views/` never imports `bridge-client/live-browser/` internals; `src/living-editor/` never imports `live-browser/` or `workspace-views/`; `src/ui-primitives/` and `src/shared/` stay neutral.
4. **Hot-File Discipline & Version Sync:** Keep edits to `src/workspace-views/WorkspaceShell.tsx`, `src/styles/tokens.css`, and `src/styles/editor.css` minimal and additive. Never hand-edit `web-canvas/package.json` `version`; use `node scripts/bump-version.mjs <X.Y.Z>`.
5. **Zero Unrequested Runtime Dependencies:** Prefer pure TypeScript modules and existing deps (`react`, `@tiptap/*`, `katex`, `shiki`, `tailwindcss`).
