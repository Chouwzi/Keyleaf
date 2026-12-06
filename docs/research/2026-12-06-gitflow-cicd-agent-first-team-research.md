# Deep Research: Gitflow CI/CD & Agent-First Development for a 4-Developer Vibe-Coding Team

**Date:** 2026-12-06  
**Repository:** `Chouwzi/VoiceNote` (Public polyglot monorepo: Web Canvas, Android Kotlin/NDK, Chrome MV3 Extension, Playwright E2E)  
**Team Profile:** 4 developers (`Chouwzi`, `ThienNguyen0210`, `Baong123`, + 1 upcoming collaborator), all working primarily via AI coding agents ("vibe coding") across potentially heterogeneous tools (Antigravity, Claude Code, Cursor, GitHub Copilot, Codex).

---

## 1. Core Paradigm Shift: Harness Engineering (`Agent = Model + Harness`)

Industry field reports from 2025–2026 (OpenAI Harness Engineering, Anthropic's long-running agent patterns, Stripe Minions, and the Linux Foundation / Agentic AI Foundation `AGENTS.md` standard) converge on a single architectural principle:

> **Reliability in agent-first teams depends ~80% on the repository harness and ~20% on the underlying model.**

When a team moves from solo vibe coding to **4 concurrent vibe coders**, failure modes compound non-linearly:

| Failure Mode | What Happens in Practice | Mechanical Mitigation in VoiceNote |
| :--- | :--- | :--- |
| **Branch Drift & Direct Commits** | An agent starts editing while checked out on `develop` or `main`, or force-pushes to fix a rebase mistake. | 3-layer enforcement: `.agents/hooks.json` (`PreToolUse` deny) + `.githooks/` (`pre-commit`, `pre-push`) + GitHub Rulesets (`non_fast_forward`, `pull_request`). |
| **Semantic Merge Conflicts** | Two agents edit different parts of `WorkspaceShell.tsx`, `types.ts`, or `tokens.css` at the same time; Git merges cleanly, app breaks subtly. | Scoped vertical slices, Hot-File Registry in `docs/architecture/repo-map.md`, frequent rebase onto `origin/develop`, and mandatory `CI Gate` + 1 human review. |
| **Vibe-Code Slop & UX Drift** | An agent adds emojis, native `<select>` controls, banned technical jargon, or bloats a core module past 1,000 lines. | Existing mechanical tests (`uxAudit.test.ts`, `liveStreamCoverage.test.ts` line ceilings, `chrome-extension/extension.test.mjs`) unified under `node scripts/verify.mjs` and required by CI. |
| **Cross-Tool Context Fragmentation** | Teammate A uses Antigravity, B uses Cursor, C uses Claude Code, D uses Copilot — rules drift across vendor files. | Single Source of Truth in root `AGENTS.md` + scoped module `AGENTS.md`; thin pointer shims in `CLAUDE.md`, `.cursor/rules/00-voicenote-agents.mdc`, and `.github/copilot-instructions.md`. |
| **Doc & Version Rot** | Instructions mention deleted scripts/files, or a release bumps `web-canvas/package.json` while leaving Android `versionName` and Chrome `manifest.json` stale. | Automated architectural linter (`node scripts/verify.mjs --harness`) validates every backticked path in agent docs, root token budget, secret hygiene, and 4-file version parity on every commit and PR. |
| **CI Deadlock from Path Filters** | Workflow-level `on.pull_request.paths` skips a workflow on docs-only PRs; GitHub Ruleset waits forever in `Pending`. | Always-run workflow with internal job-level path detection + single required **`CI Gate`** aggregator job (`if: always()`). |

---

## 2. Advice vs. Enforcement: The Three-Pillar Harness

A production agent-first repository separates **Guides** (pre-action steering), **Sensors** (post-action deterministic verification), and **Guardrails** (hard execution blocks):

1. **Guides (Progressive Disclosure, Not Monolithic Prompts):**
   - Dumping 1,500 lines of rules into a root prompt causes attention dilution and wastes context tokens on every turn.
   - Root `AGENTS.md` stays concise (enforced `<= 220` lines / `<= 14 KB`), acting as a **Constitution + Routing Map**.
   - Module rules live right next to the code (`web-canvas/AGENTS.md`, `android-app/AGENTS.md`, `chrome-extension/AGENTS.md`, `tests/e2e/AGENTS.md`).
   - Multi-step runbooks live in `.agents/skills/*/SKILL.md` so Antigravity and compatible agents load them strictly on demand.
2. **Sensors (Unified Local/CI Verification Loop):**
   - Agents must never guess which command proves their change works. One canonical entrypoint — `node scripts/verify.mjs` — inspects the git diff and runs the exact verification suite needed for touched surfaces, while `--all` and `--harness` give deterministic full and fast checks.
   - **Depth-First Harness Fixing:** Whenever any teammate's agent repeats a mistake twice, the team does not merely patch the code — they add a deterministic check to `scripts/verify.mjs` or a unit test so no agent can repeat that bug again.
3. **Guardrails (Hard Blocks):**
   - **Agent Runtime Layer:** `.agents/hooks.json` uses Antigravity's `SessionStart` (injects live git branch/sync state) and `PreToolUse` on `run_command` (hard-denies force pushes, direct commits/pushes on `main`/`develop`, destructive git resets, and staging `.env`/keystores).
   - **Git Local Layer:** Versioned `.githooks/` activated via `node scripts/setup-dev.mjs` (`git config core.hooksPath .githooks`) protects every developer regardless of which AI IDE/CLI they use.
   - **GitHub Remote Layer:** GitHub Rulesets + `ci.yml` `gitflow-policy` + `CI Gate` guarantee broken or off-process code can never enter `develop` or `main`.

---

## 3. Gitflow Engineering for a 4-Person Polyglot Repo

### 3.1 Why GitHub Rulesets Beat Classic Branch Protection
Because `Chouwzi/VoiceNote` is a **Public** repository, GitHub Rulesets are available at zero cost and provide layered branch protection, immutable tag rulesets (`v*`), and API-driven reproducibility.

### 3.2 Solving Gitflow's Two Classic CI Traps
1. **Trap 1 — Merge Strategy vs. Linear History:**
   - Enforcing `required_linear_history` on `main` or `develop` breaks Gitflow's `release/v* -> main` and `main -> develop` backmerge ancestry, causing duplicate conflict waves on the next release.
   - **Solution:** Do **not** force linear history on `main` or `develop`. Use **Squash merge** for `feature/* -> develop` (clean atomic feature history) and **Merge commit (`--no-ff`)** for `release/v* -> main`, `hotfix/v* -> main`, and `backmerge/* -> develop`.
2. **Trap 2 — Source-to-Target Branch Enforcement:**
   - GitHub Rulesets govern target branches (`main`, `develop`) but cannot natively reject a PR from `feature/foo` directly into `main`.
   - **Solution:** The `gitflow-policy` job in `.github/workflows/ci.yml` strictly validates the PR source-to-target matrix AND Conventional Commit PR titles, and feeds directly into the required `CI Gate`.

### 3.3 Polyglot CI/CD Realities Specific to VoiceNote
Codebase audit revealed four project-specific constraints that naive templates miss:
1. **Android Native C++/NDK Build Dependency:** `android-app/audio-capture/build.gradle.kts` compiles JNI `voicenote_opus` with NDK `27.0.12077973`, CMake `3.22.1`, and `xiph/opus` `v1.5.2` located via `OPUS_SOURCE_DIR` (defaulting to a local Windows path `D:/Caches/refs/opus`). Linux CI runners MUST install `ndk;27.0.12077973` + `cmake;3.22.1`, clone/cache `xiph/opus` tag `v1.5.2`, and export `OPUS_SOURCE_DIR`.
2. **Android WebView Bundle Coupling:** `web-canvas/vite.config.ts` compiles directly to `android-app/app/src/main/assets/web/` and mirrors to `web-canvas/dist/`. Therefore, Android APK builds in CI/CD must run `bun run build` in `web-canvas/` first so the packaged APK embeds the real web bundle.
3. **Offline-Safe Android Unit Tests:** `LiveAiEndpointIntegrationTest` uses `Assume.assumeTrue` when no local AI server is running, so all 6 Gradle modules' JVM unit tests run deterministically in CI without secrets.
4. **4-File SemVer Lockstep:** Release versions live in `web-canvas/package.json`, `tests/e2e/package.json`, `chrome-extension/manifest.json`, and `android-app/app/build.gradle.kts` (`versionName` + `versionCode`). `scripts/bump-version.mjs` and `scripts/verify.mjs --release` enforce exact lockstep before any tag ships.

---

## 4. Reference Standards & Sources Synthesized
- OpenAI Engineering — *Harness Engineering: Leveraging Agents in an Agent-First World* (layered architecture, mechanical linters, doc-gardening, worktree isolation)
- Anthropic Engineering — *Effective Harnesses for Long-Running Agents* (startup routines, deterministic Definition of Done, verification before completion)
- Agentic AI Foundation / Linux Foundation — *`AGENTS.md` Specification* (universal multi-agent root + scoped hierarchy, progressive disclosure)
- GitHub Docs — *Repository Rulesets REST API (`2022-11-28`), Tag Protection, and Required Status Check Aggregator Pattern*
- Gradle & Android CI Best Practices — `gradle/actions/setup-gradle`, Temurin JDK 21, `sdkmanager` pinned NDK/CMake provisioning
