---
description: Scoped Agent Rules for Keyleaf tests/e2e (Playwright 5-Tier Suite & Bridge Contract Parity)
---

# Keyleaf `tests/e2e/` — Agent Guide

Read root `AGENTS.md` first. These rules apply to every change inside `tests/e2e/`.

## Toolchain & Canonical Commands
- Package manager & runner: **Bun** (`tests/e2e/bun.lock`).
- From `tests/e2e/`:
  - `bun run typecheck` (`tsc --noEmit`)
  - `bun run test:e2e:list` (lists all registered Playwright specs)
  - `bun run test:e2e:contract` (bridge schema parity, UX lexicon, envelope & audio contract tests)
  - `bun run test:e2e:tier1` .. `bun run test:e2e:tier5` (tiered opaque-box & adversarial workloads)

## Key Shared Fixtures & Helpers
- `fixtures/lexicon/ux-rules.ts` — Typed loader over the canonical `contracts/lexicon/ux-rules.json` lexicon shared by E2E audits, `web-canvas/src/workspace-views/uxAudit.test.ts`, and `chrome-extension/extension.test.mjs`. Never weaken rules to silence a failing UI change.
- `helpers/android-runner.ts` — Serializes cross-platform Gradle invocations (`gradlew.bat` on Windows, `./gradlew` on POSIX) via a cross-process lock, scans Android strings for UX violations, verifies Kotlin/TypeScript wire-contract parity against `contracts/golden-vectors/bridge-roundtrip.json` and `contracts/seam/`, and inspects built APKs.
- `helpers/env.ts` — Environment configuration (`E2E_STAGE`, `E2E_WEB_MODE`, `E2E_LIVE_AI`, `E2E_WORKERS`).

## Hard Invariants
1. **Deterministic by Default:** Never commit `.only` in Playwright specs (`forbidOnly: Boolean(process.env.CI)` fails CI).
2. **Offline CI Compatibility:** Live AI assertions must respect `E2E_LIVE_AI=0` and skip cleanly when no local AI endpoint is reachable unless explicitly forced.
3. **Cross-Platform Paths:** Keep Windows cache fallbacks (`D:\Caches\ms-playwright`) strictly guarded by `process.platform === 'win32'` and `fs.existsSync(...)`, and avoid hardcoded absolute workspace paths in fixture scripts.
4. **5-File Version Sync:** `tests/e2e/package.json` `version` stays locked with `contracts/manifest.json`, `web-canvas/package.json`, `chrome-extension/manifest.json`, and `android-app/app/build.gradle.kts` via `node scripts/bump-version.mjs <X.Y.Z>`.
