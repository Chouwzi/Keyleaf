---
description: Scoped Agent Rules for Keyleaf chrome-extension (Manifest V3 Google Meet Companion)
---

# Keyleaf `chrome-extension/` — Agent Guide

Read root `AGENTS.md` first. These rules apply to every change inside `chrome-extension/`.

## Toolchain & Verification
- **Zero npm dependencies:** Pure vanilla JS + CSS + HTML targeting Chrome **Manifest V3**.
- OS-agnostic verification command (runs in `<1s`, no PowerShell setup required):
  ```bash
  node chrome-extension/extension.test.mjs
  ```

## Architecture & Files
- `manifest.json` — MV3 manifest with host permissions for the supported providers and no blanket loopback permission.
- `background.js` — Service worker registering meeting scripts after locking storage, opening the Side Panel, and relaying captions for the selected meeting.
- `meet-content.js` & `meet-content.css` — Content script on `https://meet.google.com/*` for live caption extraction.
- `meeting-captions.js` — Reads visible Zoom Web and Microsoft Teams Web captions.
- `workspace-config.js` - Shared validation for workspace addresses and approvals.
- `sidepanel.html`, `sidepanel.js`, `sidepanel.css` — Companion UI and synchronized workspace settings.
- `extension.test.mjs` — 12 deterministic verification checks (manifest schema, `node --check`, zero emojis, zero banned jargon cross-checked against `contracts/lexicon/ux-rules.json`, touch targets `>= 44px`, reduced motion, relay logic).

## Hard Invariants
1. **Minimal Permissions:** Never add broad host permissions (`<all_urls>`, `https://*/*`) or unnecessary Chrome APIs without explicit security review.
2. **Shared UX Lexicon:** All strings in `manifest.json`, `sidepanel.html`, `sidepanel.js`, and `meet-content.js` must pass the shared zero-emoji and zero-jargon rules from `contracts/lexicon/ux-rules.json`.
3. **5-File Version Sync:** `chrome-extension/manifest.json` `version` must stay identical to `contracts/manifest.json`, `web-canvas/package.json`, `tests/e2e/package.json`, and `android-app/app/build.gradle.kts`. Use `node scripts/bump-version.mjs <X.Y.Z>`.
4. **Clean Packaging:** Keep test files (`extension.test.mjs`), `AGENTS.md`, and dev docs excluded from release zip packages (handled by `.github/workflows/ci.yml` and `.github/workflows/release.yml`).
