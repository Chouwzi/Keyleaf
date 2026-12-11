# Keyleaf Gitflow & 4-Developer Vibe-Coding Team Protocol

This document defines the exact branching, PR, review, and release contract enforced locally (`.githooks/`, `.agents/hooks.json`) and remotely (`.github/workflows/ci.yml`, GitHub Rulesets).

---

## 1. Gitflow Branch Topology

```mermaid
flowchart LR
    MAIN["main (Production Releases: v1.0.0 .. v1.5.0)"]
    DEV["develop (Active Integration)"]
    FEAT["feature/* | fix/* | bugfix/* | chore/* | docs/* | refactor/* | test/*"]
    REL["release/vX.Y.Z"]
    HOT["hotfix/vX.Y.Z"]
    BM["backmerge/*"]

    DEV -->|"branch from origin/develop"| FEAT
    FEAT -->|"PR + CI Gate + 1 Review (Squash)"| DEV
    DEV -->|"cut release"| REL
    REL -->|"PR + Full CI Gate + 1 Review (Merge --no-ff)"| MAIN
    MAIN -->|"tag vX.Y.Z -> CD Release"| MAIN
    MAIN -->|"auto PR backmerge/* -> develop"| BM
    BM -->|"Merge --no-ff"| DEV
    MAIN -->|"urgent production fix"| HOT
    HOT -->|"PR + Full CI Gate + 1 Review (Merge --no-ff)"| MAIN
```

---

## 2. Branch Naming & Direction Matrix (Enforced by CI)

| Branch Pattern | Branch From | Allowed PR Target(s) | Recommended GitHub Merge Mode |
| :--- | :--- | :--- | :--- |
| `feature/<kebab-slug>` | `develop` | `develop` | **Squash and merge** |
| `fix/<kebab-slug>` or `bugfix/<kebab-slug>` | `develop` (or `release/v*`) | `develop`, `release/v*` | **Squash and merge** |
| `chore/<kebab-slug>`, `docs/<kebab-slug>`, `refactor/<kebab-slug>`, `test/<kebab-slug>` | `develop` | `develop` (and `chore/*`/`docs/*` -> `release/v*`) | **Squash and merge** |
| `release/v<X.Y.Z>` (or `release/<slug>`) | `develop` | `main`, `develop` | **Create a merge commit** (`--no-ff`) |
| `hotfix/<slug>` | `main` | `main`, `develop`, `release/v*` | **Create a merge commit** (`--no-ff`) |
| `backmerge/<slug>` | `main` | `develop` | **Create a merge commit** (`--no-ff`) |

> **Why `--no-ff` merge commits for `release/*`, `hotfix/*`, and `backmerge/*`?**  
> Squashing a release branch into `main` severs commit ancestry between `main` and `develop`, guaranteeing painful merge conflicts on the next release. Use **Squash** for `feature/* -> develop`, and **Merge commit** for `release/*` / `hotfix/*` / `backmerge/*`.

---

## 3. Conventional Commits & PR Titles (Enforced Locally + CI)

Format: `<type>(<optional-scope>): <imperative lowercase summary>`

- **Allowed types:** `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`
- **Recommended scopes:** `web`, `editor`, `visual`, `audio`, `ai`, `android`, `desktop`, `apple`, `cloud`, `ext`, `e2e`, `contracts`, `ci`, `harness`, `docs`, `release`
- **Examples:**
  - `feat(editor): add collapsible callout keyboard shortcut`
  - `fix(audio): prevent VAD ring buffer underflow on pause`
  - `chore(release): prepare v1.6.0`

---

## 4. Daily Protocol for 4 Concurrent Vibe Coders

1. **One Task = One Short-Lived Branch (or Git Worktree):**
   ```bash
   git fetch origin
   git checkout -b feature/<your-task> origin/develop
   ```
   Never prompt an agent while sitting on `main` or `develop`. Local hooks and `.agents/hooks.json` hard-block edits, commits, and pushes on protected branches (you can also check branch compliance explicitly with `node scripts/verify.mjs --check-gitflow`).
2. **Declare Scope Before Prompting:**
   Tell your agent explicitly which folder(s) it owns and which hot files are off-limits (see `docs/architecture/repo-map.md`). Keep each PR focused on **one vertical slice** (target `<= 25` changed files / `<= 600` net lines where feasible).
3. **Sync Frequently During Long Sessions:**
   Because 4 vibe coders ship fast, `develop` moves quickly:
   ```bash
   git fetch origin && git rebase origin/develop
   ```
4. **Verify Mechanically Before Pushing:**
   Every agent MUST run `node scripts/verify.mjs` (or `node scripts/verify.mjs --all` for cross-surface changes) and paste real command output into the PR description. Never claim "tests pass" without fresh output.
5. **Human-in-the-Loop Peer Review:**
   - Open a **Draft PR** while iterating with an agent; mark **Ready for Review** once `CI Gate` is green.
   - Another teammate reviews architecture, UX rules, security, and hot-file diffs (1 approving review required by GitHub Rulesets).
   - Repo admin (`Chouwzi`) has PR-only bypass for urgent off-hours unblocking, while direct pushes to `main` and `develop` remain blocked for everyone.

---

## 5. Release & Hotfix Runbook

### Standard Release (`develop -> main -> tag -> CD -> backmerge`)
1. Create release branch from latest `develop`:
   ```bash
   git fetch origin && git checkout -b release/v1.6.0 origin/develop
   ```
2. Bump all **8 version files** (`contracts/manifest.json`, `web-canvas/package.json`, `tests/e2e/package.json`, `chrome-extension/manifest.json`, `android-app/app/build.gradle.kts`, `desktop-app/Cargo.toml`, `apple-app/Config/Version.xcconfig`, `cloud-backbone/package.json`) + Android `versionCode` & Apple `CURRENT_PROJECT_VERSION` atomically:
   ```bash
   node scripts/bump-version.mjs 1.6.0
   node scripts/verify.mjs --release v1.6.0
   git commit -am "chore(release): prepare v1.6.0"
   git push -u origin release/v1.6.0
   ```
3. Open PR `release/v1.6.0 -> main` (CI automatically sets `force_all = true`, running Harness + Web + Chrome Extension + Web E2E + Android Unit Tests & APK + Desktop Rust Ubuntu/macOS + Apple iOS Swift 6 + Cloud Backbone).
4. After 1 approval and green `CI Gate`, **Create a merge commit** into `main`.
5. Wait for `.github/workflows/backmerge.yml` to automatically open a `backmerge/* -> develop` PR and merge it with a merge commit. Note: `.github/workflows/backmerge.yml` prefers `secrets.BACKMERGE_TOKEN` (falling back to `secrets.GITHUB_TOKEN`) for both `actions/checkout` and `GH_TOKEN`; configuring `BACKMERGE_TOKEN` ensures auto-created/updated backmerge PRs trigger `CI Gate` automatically without needing a manual close/reopen.
6. Tag `main` with an annotated tag to trigger automated CD (`.github/workflows/release.yml`):
   ```bash
   git fetch origin && git checkout main && git pull --ff-only
   git tag -a v1.6.0 -m "Release v1.6.0: <highlights>"
   git push origin v1.6.0
   ```
   `.github/workflows/release.yml` automatically builds and attaches Keyleaf Web bundle `.zip`, Chrome Extension `.zip`, Android `.apk` (verified for 16 KB ELF page alignment), and `SHA256SUMS.txt` to a GitHub Release.

### Emergency Hotfix (`main -> hotfix/* -> main + backmerge -> develop`)
1. Branch from `origin/main`: `git checkout -b hotfix/v1.6.1 origin/main`
2. Apply minimal fix + `node scripts/bump-version.mjs 1.6.1` + `node scripts/verify.mjs --release v1.6.1`.
3. Open PR `hotfix/v1.6.1 -> main` -> Merge commit -> tag `v1.6.1` -> merge auto-opened `backmerge/* -> develop` PR.
