---
description: Scoped Agent Rules for web-canvas (React 19, TipTap 3, Vite 8, Bun, Vitest)
---

# `web-canvas/` — Agent Guide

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
- `src/ui-primitives/`: Reusable accessible primitives (`CustomSlider`, `Icon`, etc.).
- `src/workspace-views/`: Page-level workspace shell, sidebar, studio rail, Q&A assistant, settings dialog.
- `src/shared/`: Neutral document/visual formatting, GFM table parsing, highlight vocabulary, and capture preference schemas shared cleanly across layers.
- `src/styles/`: Design tokens (`tokens.css`) and editor styles (`editor.css`).

## Hard Invariants (CI-Enforced)
1. **Wire Contract:** `src/bridge-client/types.ts` mirrors Kotlin DTOs in `android-app/core-model/`. Do not modify its schema unless explicitly asked and paired with Android updates.
2. **UX Audit (`src/workspace-views/uxAudit.test.ts`):**
   - Zero emojis anywhere in UI components/copy.
   - Zero native `<select>`, `<input type="checkbox">`, `<input type="range">`, or `window.alert/confirm/prompt`.
   - Zero banned internal engineering jargon in visible UI labels (`VAD`, `Silero`, `TipTap`, `ProseMirror`, `NodeView`, `System Prompt`, `Context Window`, `Latency`, `Base URL`, `API Key`, etc.).
   - Keep `@media (prefers-reduced-motion: reduce)` intact for every animation.
3. **Architectural Seam Gates (`src/bridge-client/live-browser/liveStreamCoverage.test.ts`):**
   - Enforces ADR-001 import-direction and behavioral seam gates instead of artificial file line ceilings.
   - `src/bridge-client/` never imports from `living-editor/` or `workspace-views/`; `src/workspace-views/` production files never import from `bridge-client/live-browser/`; `src/shared/` stays neutral.
   - Keep deepened domain modules (Live Note Synthesis, Browser Audio & Media, Neutral Document/Visual Formatting) cohesive with explicit preference passing and test behavior across their interfaces.
4. **Hot-File Discipline:** Keep edits to `src/workspace-views/WorkspaceShell.tsx`, `src/styles/tokens.css`, and `src/styles/editor.css` minimal and additive to avoid colliding with teammates.
5. **Zero Unrequested Runtime Dependencies:** Prefer pure TypeScript modules and existing deps (`react`, `@tiptap/*`, `katex`, `shiki`, `tailwindcss`).
