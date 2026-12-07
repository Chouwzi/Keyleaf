---
description: Keyleaf Agent-First Engineering Constitution, Gitflow Contract, and Routing Map
---

# Keyleaf — Agent-First Constitution (`AGENTS.md`)

Keyleaf is a multi-surface polyglot monorepo built by a **4-developer vibe-coding team**. Every AI agent (Antigravity, Claude Code, Cursor, Copilot, Codex) MUST follow this file as the single source of truth. Keep this file concise (`<= 120` lines); put deep details in scoped `AGENTS.md`, `.agents/skills/`, or `docs/`.

> **Naming Boundary:** Product, brand, docs, packages, Android `com.keyleaf.*` (`applicationId = "com.keyleaf.app"`), JNI (`libkeyleaf_opus.so`), skills, and CI are **Keyleaf** (`Chouwzi/Keyleaf`).

---

## 1. Mandatory Session Startup (Run First Every Time)

1. Check branch and working tree: `git status -sb`
2. If you are on `main` or `develop`, **STOP before editing any file** and branch from latest `origin/develop`:
   ```bash
   git fetch origin && git checkout -b feature/<kebab-slug> origin/develop
   ```
3. Check active PRs / recent commits (`git log -n 5 --oneline`) so you do not collide with a teammate's active edits.
4. Read the scoped `AGENTS.md` for every surface you will touch (see Section 2).

---

## 2. Repository Map & Progressive Disclosure

| Surface / Area | Path | Scoped Guide (Read Before Editing) |
| :--- | :--- | :--- |
| Web Canvas (React 19 + TipTap + Vite PWA) | `web-canvas/` | `web-canvas/AGENTS.md` |
| Android App (Kotlin 2.2 + Gradle + NDK/Opus) | `android-app/` | `android-app/AGENTS.md` |
| Desktop App (Rust/Tauri v2 Win + macOS) | `desktop-app/` | `desktop-app/AGENTS.md` |
| Apple iOS App (Swift 6 + WKWebView + Ext) | `apple-app/` | `apple-app/AGENTS.md` |
| Cloud Backbone (Supabase RLS + CF Workers) | `cloud-backbone/` | `cloud-backbone/AGENTS.md` |
| Chrome Extension (MV3 Google Meet) | `chrome-extension/` | `chrome-extension/AGENTS.md` |
| End-to-End Suite (Playwright 5-Tier) | `tests/e2e/` | `tests/e2e/AGENTS.md` |
| Architecture & Hot-File Registry | `docs/architecture/` | `docs/architecture/repo-map.md` |
| Gitflow & Release Protocol | `docs/architecture/` | `docs/architecture/gitflow-and-team-protocol.md` |
| Design System & Token Reference | `docs/design/` | `docs/design/DESIGN.md` |

### Workspace Skills (Load On Demand)
- Gitflow branching, PRs, releases, hotfixes -> `.agents/skills/gitflow-team-workflow/SKILL.md`
- Running and debugging the verification harness -> `.agents/skills/keyleaf-verify-harness/SKILL.md`
- Multi-developer vibe-coding collision safety -> `.agents/skills/vibe-safe-collaboration/SKILL.md`

---

## 3. Hard Gitflow Rules (Enforced by Hooks & CI)

- **NEVER** commit or push directly to `main` or `develop`.
- **NEVER** run `git push --force` on `main`, `develop`, or shared branches; never bypass hooks with `--no-verify`.
- **Branch naming:**
  - From `origin/develop`: `feature/<slug>`, `fix/<slug>`, `bugfix/<slug>`, `chore/<slug>`, `docs/<slug>`, `refactor/<slug>`, `test/<slug>`, `release/vX.Y.Z`
  - From `origin/main`: `hotfix/<slug>`
- **PR direction matrix:**
  - `feature/*`, `fix/*`, `bugfix/*`, `chore/*`, `docs/*`, `refactor/*`, `test/*` -> target `develop` (Squash merge).
  - `release/*`, `hotfix/*` -> target `main` (Merge commit `--no-ff`), then backmerge into `develop`.
- **Commit & PR title format:** Conventional Commits (`feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`), e.g. `feat(editor): add table copy button`.

---

## 4. 4-Developer Vibe-Coding Safety Rules

1. **Vertical Slices, Not Mega-PRs:** Target `<= 25` changed files per PR. Do not refactor unrelated modules during a feature task.
2. **Protect Hot-Conflict Files:** Treat `contracts/`, `web-canvas/src/bridge-client/types.ts`, `android-app/core-model/`, `web-canvas/src/workspace-views/WorkspaceShell.tsx`, `web-canvas/src/styles/tokens.css`, `web-canvas/src/styles/editor.css`, and `tests/e2e/fixtures/lexicon/ux-rules.ts` as high-contention zones. Extract new UI into new component/hook files and keep hot-file diffs minimal.
3. **Wire-Contract Freeze by Default:** Do NOT alter `contracts/`, `web-canvas/src/bridge-client/types.ts`, or Android bridge DTOs unless explicitly required — and update TypeScript, Kotlin, schemas, and parity tests in the same PR.
4. **No Unrequested Dependencies:** Do not install new npm/Gradle packages without explicit human confirmation. Keep `chrome-extension/` zero-dependency and `android-app/` free of Jetpack Compose.
5. **8-File Version Lockstep:** Never hand-edit version strings individually across `contracts/manifest.json`, `web-canvas/package.json`, `tests/e2e/package.json`, `chrome-extension/manifest.json`, `android-app/app/build.gradle.kts`, `desktop-app/Cargo.toml`, `apple-app/Config/Version.xcconfig`, and `cloud-backbone/package.json`. Use `node scripts/bump-version.mjs <X.Y.Z>`.
6. **Zero Secret Leaks:** Never commit `.env`, API keys, tokens, `local.properties`, `*.keystore`, `*.p12`, `*.pfx`, or `id_rsa`.
7. **Depth-First Harness Fixing:** If a mistake repeats across sessions, add a deterministic test or check to `scripts/verify.mjs` instead of only patching one symptom.

---

## 5. Non-Negotiable Quality Invariants & Definition of Done

- **UX Rules (Mechanically Tested):** Canonical lexicon in `contracts/lexicon/ux-rules.json` — zero emojis in UI/extension strings, zero native `<select>`/`checkbox`/`range`, zero `window.alert/confirm/prompt`, zero banned internal jargon, and full `prefers-reduced-motion` support.
- **Architectural Seam Gates (ADR-001):** Respect ADR-001 import-direction and behavioral seam gates in `web-canvas/src/bridge-client/live-browser/liveStreamCoverage.test.ts` (no artificial file line ceilings; `bridge-client/` never imports `living-editor/` or `workspace-views/`, and `workspace-views/` never reaches into `bridge-client/live-browser/` internals).
- **Mandatory Verification Before Claiming Done or Opening a PR:**
  ```bash
  node scripts/verify.mjs
  ```
  - Targeted/machine modes: `--harness`, `--contracts`, `--ux`, `--seam`, `--cloud`, `--desktop`, `--apple`, `--android`, `--check-gitflow`, `--json`, or `--all`.
  - Rebase onto latest `origin/develop` (`git fetch origin && git rebase origin/develop`), re-run verification, and paste fresh command output in the PR body.
