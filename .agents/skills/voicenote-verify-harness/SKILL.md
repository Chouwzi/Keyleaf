---
name: voicenote-verify-harness
description: >-
  Use this skill when verifying code changes, debugging failing CI checks,
  validating release readiness, or updating VoiceNote's architectural/doc harness
  before committing or opening a pull request.
---

# VoiceNote Verification Harness Runbook

One canonical script (`scripts/verify.mjs`) runs the same deterministic checks locally and in GitHub Actions.

## Modes & Commands

| Goal | Command |
| :--- | :--- |
| Fast diff-aware verification (default before push/PR) | `node scripts/verify.mjs` |
| Architectural, doc-freshness, version-sync, and secret lint (<1s) | `node scripts/verify.mjs --harness` |
| Full Web + Extension + Harness + E2E typecheck | `node scripts/verify.mjs --all` |
| Full check including Android Gradle unit tests | `node scripts/verify.mjs --all --android` |
| Release preflight (checks tag matches all 4 version files + SemVer) | `node scripts/verify.mjs --release vX.Y.Z` |
| Explicit surface selection | `node scripts/verify.mjs --web --ext --e2e` |

## Interpreting Common Failures

1. **`AGENTS.md` / Skill broken path check failed:**
   - A backticked relative path inside `AGENTS.md`, `*/AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, or `.agents/skills/*/SKILL.md` no longer exists on disk.
   - Update the documentation path or restore the missing file; never disable the check.
2. **Version lockstep check failed:**
   - The 4 version files (`web-canvas/package.json`, `tests/e2e/package.json`, `chrome-extension/manifest.json`, `android-app/app/build.gradle.kts`) drifted out of sync.
   - Fix atomically with `node scripts/bump-version.mjs <X.Y.Z>`.
3. **`uxAudit.test.ts` or `chrome-extension/extension.test.mjs` failed:**
   - Remove emojis, replace native `<select>`/`checkbox`/`range` with custom primitives from `web-canvas/src/ui-primitives/`, replace banned engineering jargon with plain user language, and preserve `prefers-reduced-motion`.
   - Never weaken `tests/e2e/fixtures/lexicon/ux-rules.ts` to bypass a UI regression.
4. **`liveStreamCoverage.test.ts` line ceiling exceeded:**
   - Extract cohesive helpers into a sibling module instead of raising the line ceiling.
5. **Android build fails with `libopus not found`:**
   - Clone `https://github.com/xiph/opus` at tag `v1.5.2` and export `OPUS_SOURCE_DIR` pointing to it before running Gradle.

## Depth-First Harness Improvement Rule
When a bug or agent mistake slips past verification twice, add a deterministic test or a new check in `scripts/verify.mjs` in the same PR so neither humans nor agents can reintroduce it.
