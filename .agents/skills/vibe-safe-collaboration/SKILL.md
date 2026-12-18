---
name: vibe-safe-collaboration
description: >-
  Use this skill when planning or executing a vibe-coding session alongside the
  other 3 Keyleaf teammates to prevent merge conflicts, wire-contract breakage,
  vibe-code slop, and cross-branch collisions.
---

# Keyleaf Vibe-Safe Collaboration Playbook (4 Concurrent Vibe Coders)

Keyleaf has 4 developers prompting AI agents concurrently. Follow this playbook so parallel agent sessions stay fast, mergeable, and conflict-free.

## 1. Pre-Flight Scope Lock (Before Writing Code)

1. Check active teammate work before starting:
   ```bash
   git fetch origin
   gh pr list --state open --json number,title,headRefName,author
   ```
2. Define a **narrow vertical slice** in 1-2 sentences:
   - Which surface(s) are in scope (`web-canvas/`, `android-app/`, `chrome-extension/`, `tests/e2e/`, `contracts/`)?
   - Which specific files may be created or modified?
   - Which hot files are **explicitly off-limits**?
3. If working on two independent tasks simultaneously, use an isolated Git worktree (`git worktree add ../keyleaf-<slug> -b feature/<slug> origin/develop`) rather than stashing or mixing changes on one branch.

## 2. Hot-File & Wire-Contract Discipline

Consult `docs/architecture/repo-map.md` Section 3 before touching:
- `contracts/` (`contracts/manifest.json`, `contracts/lexicon/ux-rules.json`, `contracts/seam/`, `contracts/golden-vectors/`)
- `web-canvas/src/bridge-client/types.ts` and `android-app/core-model/`
- `web-canvas/src/workspace-views/WorkspaceShell.tsx`
- `web-canvas/src/styles/tokens.css` and `web-canvas/src/styles/editor.css`
- `tests/e2e/fixtures/lexicon/ux-rules.ts` (typed loader over canonical `contracts/lexicon/ux-rules.json`)

**Anti-Collision Pattern:** Put new state, UI widgets, and pure logic in **new, focused files** (`*.ts` / `*.tsx`), then wire them into `WorkspaceShell.tsx` with the smallest possible 3-10 line diff.

## 3. Keeping PRs Reviewable for Vibe-Coding Teammates

- **Target size:** `<= 25` files changed, single coherent goal. Split large refactors from feature additions.
- **Draft first, Ready after green:** Open a Draft PR early so teammates see which files you are touching; convert to Ready for Review once `node scripts/verify.mjs` and `CI Gate` are green.
- **Human-in-the-loop checklist:** Never merge AI-generated edits to security-sensitive paths (extension permissions, SVG/HTML sanitizers, local AI proxy `web-canvas/vite.config.ts`, GitHub Actions workflows, secrets/storage) without careful line-by-line human inspection.
- **Zero drive-by formatting:** Do not reformat untouched files or rename existing CSS variables/exports outside your task scope.
