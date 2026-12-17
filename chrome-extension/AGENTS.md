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
- `chrome-extension/manifest.json` - MV3 manifest with host permissions for Google Meet, Zoom Web, Microsoft Teams Web, YouTube (`https://www.youtube.com/*`, `https://m.youtube.com/*`), and localhost workspace ports, with no blanket loopback permission and no static `content_scripts`.
- `chrome-extension/background.js` - Service worker registering 3 `ISOLATED`-world scripts (`keyleaf-google-meet`, `keyleaf-zoom-teams`, `keyleaf-youtube`) after locking storage (`TRUSTED_CONTEXTS`), opening the Side Panel, tracking per-window stage subscriptions, and relaying captions plus ephemeral in-memory stage frames (`keyleaf-stage-stream`) without persisting frames to `chrome.storage.session`.
- `chrome-extension/stage-capture.js` - CSP-safe `ISOLATED`-world stage capture engine (`OffscreenCanvas` 2 Hz `160x90` sensor, class-agnostic Meet/Teams/Zoom `<video>` + Zoom `<canvas>` scoring, 3-read blank/WebGL & DRM fallback, chatter-aware rate caps, monotonic `captureEpoch`, and no-panel zero-work lifecycle).
- `chrome-extension/meet-content.js` & `chrome-extension/meet-content.css` - Content script on `https://meet.google.com/*` for live caption extraction and stage capture integration.
- `chrome-extension/meeting-captions.js` - Reads visible Zoom Web and Microsoft Teams Web captions and integrates isolated stage capture.
- `chrome-extension/youtube-content.js` - Content script on `https://www.youtube.com/*` and `https://m.youtube.com/*` (`/watch` and `/live/*`) with strict `#movie_player` video pinning, ad suppression & purge, SPA navigation purges, pause settle capture, and rolling caption deduplication.
- `chrome-extension/workspace-config.js` - Shared validation for workspace addresses and approvals.
- `chrome-extension/sidepanel.html`, `chrome-extension/sidepanel.js`, `chrome-extension/sidepanel.css` - Companion UI, synchronized workspace settings, gated Base64-to-Transferable `ArrayBuffer` stage frame forwarding, and YouTube status badges.
- `chrome-extension/extension.test.mjs` - Deterministic verification suite (manifest schema, `node --check`, zero emojis, zero banned jargon cross-checked against `contracts/lexicon/ux-rules.json`, touch targets `>= 44px`, reduced motion, stage scoring/rate-cap/epoch safety, YouTube ad/SPA/caption behavior, and window-isolated relay logic).

## Hard Invariants
1. **Minimal Permissions & Zero MAIN World:** Never add broad host permissions (`<all_urls>`, `https://*/*`), unnecessary Chrome APIs, or `world: 'MAIN'` content scripts without explicit security review.
2. **Shared UX Lexicon:** All strings in `chrome-extension/manifest.json`, `chrome-extension/sidepanel.html`, `chrome-extension/sidepanel.js`, `chrome-extension/meet-content.js`, `chrome-extension/stage-capture.js`, and `chrome-extension/youtube-content.js` must pass the shared zero-emoji and zero-jargon rules from `contracts/lexicon/ux-rules.json`.
3. **8-File Version Sync:** `chrome-extension/manifest.json` `version` must stay identical to `contracts/manifest.json`, `web-canvas/package.json`, `tests/e2e/package.json`, `android-app/app/build.gradle.kts`, `desktop-app/Cargo.toml`, `apple-app/Config/Version.xcconfig`, and `cloud-backbone/package.json`. Use `node scripts/bump-version.mjs <X.Y.Z>`.
4. **Clean Packaging:** Keep test files (`chrome-extension/extension.test.mjs`), `chrome-extension/AGENTS.md`, and dev docs excluded from release zip packages (handled by `.github/workflows/ci.yml` and `.github/workflows/release.yml`).
