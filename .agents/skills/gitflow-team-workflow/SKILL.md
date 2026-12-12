---
name: gitflow-team-workflow
description: >-
  Use this skill when starting a new branch, committing, rebasing onto develop,
  opening a pull request, cutting a release/vX.Y.Z branch, creating a hotfix,
  or synchronizing main back into develop in Keyleaf.
---

# Keyleaf Gitflow Team Workflow

Runbook for strict Gitflow execution across Keyleaf's 4-developer vibe-coding team. Full policy reference: `docs/architecture/gitflow-and-team-protocol.md`.

## 1. Starting Any Feature, Fix, or Chore

1. Verify clean working tree and sync remote refs:
   ```bash
   git fetch origin --prune
   git status -sb
   ```
2. Branch strictly from `origin/develop` (never commit on `main` or `develop`):
   ```bash
   git checkout -b feature/<kebab-slug> origin/develop
   ```
   Allowed prefixes for `develop`: `feature/`, `fix/`, `bugfix/`, `chore/`, `docs/`, `refactor/`, `test/`.
3. Check recent commits and open PRs (`gh pr list`) to verify no teammate is editing the same hot files (`contracts/`, `web-canvas/src/workspace-views/WorkspaceShell.tsx`, `web-canvas/src/bridge-client/types.ts`, `web-canvas/src/styles/tokens.css`, `web-canvas/src/styles/editor.css`).

## 2. Committing & Preparing a Pull Request

1. Keep commits atomic with Conventional Commits (`feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`):
   ```bash
   git commit -m "feat(editor): add table copy shortcut"
   ```
2. Before pushing or opening a PR, sync with latest `origin/develop` and verify:
   ```bash
   git fetch origin
   git rebase origin/develop
   node scripts/verify.mjs
   ```
3. Push the branch and open a PR targeting `develop` (use `--draft` while still iterating):
   ```bash
   git push -u origin HEAD
   gh pr create --base develop --title "feat(editor): add table copy shortcut" --fill
   ```
4. Wait for `CI Gate` to turn green and request 1 teammate review. Merge feature PRs with **Squash and merge**.

## 3. Cutting a Release (`release/vX.Y.Z`)

1. Branch from latest `origin/develop`:
   ```bash
   git fetch origin && git checkout -b release/vX.Y.Z origin/develop
   ```
2. Bump all 5 version files (`contracts/manifest.json`, `web-canvas/package.json`, `tests/e2e/package.json`, `chrome-extension/manifest.json`, `android-app/app/build.gradle.kts`) and Android `versionCode` atomically:
   ```bash
   node scripts/bump-version.mjs X.Y.Z
   node scripts/verify.mjs --release vX.Y.Z
   git commit -am "chore(release): prepare vX.Y.Z"
   git push -u origin release/vX.Y.Z
   ```
3. Open PR `release/vX.Y.Z -> main`. Wait for full-matrix `CI Gate` + 1 review, then merge using **Create a merge commit** (`--no-ff`, NEVER squash).
4. Merge the auto-created `backmerge/* -> develop` PR (from `.github/workflows/backmerge.yml`, which uses `BACKMERGE_TOKEN` when configured or falls back to `GITHUB_TOKEN`) using **Create a merge commit**.
5. Tag `main` to trigger `.github/workflows/release.yml` (CD):
   ```bash
   git fetch origin && git checkout main && git pull --ff-only
   git tag -a vX.Y.Z -m "Release vX.Y.Z: <summary>"
   git push origin vX.Y.Z
   ```

## 4. Emergency Production Hotfix (`hotfix/<slug>`)

1. Branch from `origin/main`:
   ```bash
   git fetch origin && git checkout -b hotfix/vX.Y.Z origin/main
   ```
2. Apply minimal targeted fix, bump patch version across all 5 version files via `node scripts/bump-version.mjs X.Y.Z`, and run `node scripts/verify.mjs --release vX.Y.Z`.
3. Open PR `hotfix/vX.Y.Z -> main` -> Merge commit -> tag `vX.Y.Z` -> merge auto-opened `backmerge/* -> develop` PR.
