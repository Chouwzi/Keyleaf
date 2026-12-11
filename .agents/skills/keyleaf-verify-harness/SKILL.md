---
name: keyleaf-verify-harness
description: >-
  Use this skill when verifying code changes, debugging failing CI checks,
  validating release readiness, or updating Keyleaf's architectural/doc harness
  before committing or opening a pull request.
---

# Keyleaf Verification Harness Runbook

One canonical script (`scripts/verify.mjs`) runs the same deterministic checks locally and in GitHub Actions.

## Modes & Commands

| Goal | Command |
| :--- | :--- |
| Fast diff-aware verification (default before push/PR) | `node scripts/verify.mjs` |
| Architectural, living-doc, 8-file version lockstep, Unicode/Bidi, extension & secret lint | `node scripts/verify.mjs --harness` |
| Strict `contracts/` JSON/schema validation & TS/Kotlin wire-contract parity | `node scripts/verify.mjs --contracts` |
| Web UX audit + Chrome Extension UX/lexicon suite | `node scripts/verify.mjs --ux` |
| ADR-001 import-direction & behavioral seam gates | `node scripts/verify.mjs --seam` |
| Validate current Gitflow branch name (rejects `main`/`develop` unless `--allow-protected`) | `node scripts/verify.mjs --check-gitflow` |
| Machine-readable JSON summary (combinable with any mode) | `node scripts/verify.mjs --all --json` |
| Full Harness + Contracts + Web + Extension + E2E typecheck + Cloud | `node scripts/verify.mjs --all` |
| Full check including Android Gradle unit tests | `node scripts/verify.mjs --all --android` |
| Cloud Backbone `bun test` + pinned TypeScript typecheck | `node scripts/verify.mjs --cloud` |
| Desktop Rust `cargo test` + `cargo clippy` | `node scripts/verify.mjs --desktop` |
| Apple iOS `KeyleafCore` Swift 6 tests (macOS / `macos-15` CI) | `node scripts/verify.mjs --apple` |
| Release preflight (checks SemVer tag matches all 8 version files) | `node scripts/verify.mjs --release vX.Y.Z` |
| Explicit surface selection | `node scripts/verify.mjs --web --ext --e2e --cloud --desktop --apple --android` |

## Interpreting Common Failures

1. **Living-doc broken path check failed:**
   - A backticked relative path inside `AGENTS.md`, `web-canvas/AGENTS.md`, `android-app/AGENTS.md`, `desktop-app/AGENTS.md`, `apple-app/AGENTS.md`, `cloud-backbone/AGENTS.md`, `chrome-extension/AGENTS.md`, `tests/e2e/AGENTS.md`, `CLAUDE.md`, `README.md`, `GLOSSARY.md`, `.github/copilot-instructions.md`, `.cursor/rules/00-keyleaf-agents.mdc`, `.agents/skills/`, `docs/architecture/`, or `docs/adr/` no longer exists on disk.
   - Update the documentation path or restore the missing file; never disable the check.
2. **8-file version lockstep check failed:**
   - The 8 version files (`contracts/manifest.json`, `web-canvas/package.json`, `tests/e2e/package.json`, `chrome-extension/manifest.json`, `android-app/app/build.gradle.kts`, `desktop-app/Cargo.toml`, `apple-app/Config/Version.xcconfig`, `cloud-backbone/package.json`) drifted out of sync.
   - Fix atomically with `node scripts/bump-version.mjs <X.Y.Z>`.
3. **`uxAudit.test.ts` or `chrome-extension/extension.test.mjs` failed (`--ux`):**
   - Remove emojis, replace native `<select>`/`checkbox`/`range` with custom primitives from `web-canvas/src/ui-primitives/`, replace banned engineering jargon with plain user language, and preserve `prefers-reduced-motion`.
   - Never weaken `contracts/lexicon/ux-rules.json` or `tests/e2e/fixtures/lexicon/ux-rules.ts` to bypass a UI regression.
4. **ADR-001 architectural seam gate failed (`--seam`, `web-canvas/src/bridge-client/live-browser/liveStreamCoverage.test.ts`):**
   - Artificial file line ceilings are retired per `docs/adr/ADR-001-replace-line-ceilings-with-seam-gates.md`.
   - Fix inverted layer imports (`bridge-client/` never imports `living-editor/` or `workspace-views/`; `workspace-views/` never reaches into `bridge-client/live-browser/` internals; `living-editor/` never imports `live-browser/` or `workspace-views/`; `ui-primitives/` and `shared/` stay neutral) and verify behavior across module interfaces.
5. **Android build fails with `libopus not found` or `JdkImageTransform`:**
   - Use HotSpot JDK 21+ (Temurin 21 or 23; avoid GraalVM/LibericaNIK), clone `https://github.com/xiph/opus` at tag `v1.5.2`, and export `OPUS_SOURCE_DIR` pointing to it (or source optional Windows helper `scripts/env-setup.ps1`) before running Gradle.

## Depth-First Harness Improvement Rule
When a bug or agent mistake slips past verification twice, add a deterministic test or a new check in `scripts/verify.mjs` in the same PR so neither humans nor agents can reintroduce it.
