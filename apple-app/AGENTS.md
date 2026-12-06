---
description: Scoped Agent Rules for Keyleaf apple-app (iOS Swift 6 KeyleafCore Package & Thin Shell)
---

# Keyleaf `apple-app/` — Agent Guide

Read root `AGENTS.md` first. These rules apply to every change inside `apple-app/`.

## Surface Layout & Core Seam
- `apple-app/Config/Version.xcconfig` — SemVer lockstep (`MARKETING_VERSION = 1.5.0`, `CURRENT_PROJECT_VERSION = 1`). Update only via `node scripts/bump-version.mjs <X.Y.Z>`.
- `apple-app/KeyleafCore/Package.swift` — Pure Swift 6 (`swift-tools-version: 6.0`, `platforms: [.macOS(.v14), .iOS(.v17)]`) core library with zero third-party SPM dependencies:
  - `Sources/KeyleafCore/HostLinkFrames.swift`: Canonical 4-frame `HostLink` v2 `Sendable` + `Codable` types and strict validator matching `contracts/seam/{host-link,notebook,capture,playback,vault}.schema.json` and `contracts/golden-vectors/host-link-v2.json`.
  - `Sources/KeyleafCore/FractionalIndex.swift`: Base-62 `FractionalIndex` (`0-9A-Za-z`, `MID_CHAR = "V"`, zero local full-lecture rebalance per ADR-003).
  - `Sources/KeyleafCore/LoopbackAssetAdapter.swift`: `Network.framework` `NWListener` bound strictly to `127.0.0.1` (ephemeral port) behind a per-launch 256-bit CSPRNG hex token (`/<token>/...`), constant-time token compare, canonicalized path containment, strict `Host` check, and CSP/`nosniff` headers so `WKWebView` gets `window.isSecureContext === true`.
  - `Sources/KeyleafCore/OggRangeBisection.swift`: RFC 7845 Ogg/Opus parser (CRC-32, `OpusHead`, bounded `<= 256 KiB` multi-page `OpusTags`) and bitrate-interpolated HTTP `Range` bisection with 80 ms pre-roll (clamped `>= 0 ms`), `<= 12` iterations, crash-truncated no-EOS safety, and zero `.ogg.idx` sidecar per ADR-002.
  - `Sources/KeyleafCore/KeyleafSQLiteStore.swift`: SQLite3 WAL (`foreign_keys = ON`), App Group container support, FTS5 `unicode61 remove_diacritics 2 tokenchars '_:#+-'` with Vietnamese `đ/Đ -> d/D` folding triggers, `user_locked` preservation, plain `studio_preferences` & `endpoint_config`, and `sync_outbox` idempotency.
  - `Sources/KeyleafCore/KeychainVault.swift`: `SecretBackend` protocol + Security.framework `KeychainSecretBackend` (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, App Group access group support) + fail-closed `KeychainVault` with tri-state partial-secret merge and redacted `VaultProjection`.
  - `Sources/KeyleafCore/HostLinkRouter.swift`: 4-domain `actor HostLinkRouter` (`notebook`, `capture`, `playback`, `vault`) with monotonic per-domain generations and 15–30 Hz coalesced telemetry throttle (`minIntervalMs = 33`).

## iOS Thin Shell & App Group Invariants
- **Single Inset Seam:** `WKWebView` MUST set `scrollView.contentInsetAdjustmentBehavior = .never` and `scrollView.bounces = false` so `web-canvas` owns safe-area padding with zero double inset.
- **Origin & Frame Pinning:** `WKWebView` message handlers MUST verify `message.frameInfo.isMainFrame == true` and loopback origin (`http://127.0.0.1:<port>`); route external links to `SFSafariViewController`.
- **Shared App Group:** App, Widget/ControlWidget, Live Activity, and Share Extension share `group.com.keyleaf.shared` for SQLite WAL storage and Keychain access group coordination.

## Canonical Verification Commands
From repository root (on macOS / `macos-15` CI):
- Unit & golden-vector tests: `swift test --package-path apple-app/KeyleafCore`
- Cross-surface harness check: `node scripts/verify.mjs --harness --check-gitflow`

## Hard Invariants
1. **Strict Swift 6 Concurrency:** Zero data-race warnings; prefer `Sendable` value types and `actor`; use `@unchecked Sendable` ONLY when all mutable state is guarded by `NSLock` or a dedicated serial queue.
2. **Zero Raw Secrets:** Never expose raw `apiKey` or `cfAccessClientSecret` in `VaultProjection`, logs, `description`, or `debugDescription`.
3. **UX Copy Cleanliness:** All user-facing `userMessage` strings must remain free of emojis and banned internal jargon from `contracts/lexicon/ux-rules.json`.
4. **Version Lockstep:** Never hand-edit `MARKETING_VERSION` in `apple-app/Config/Version.xcconfig` independently; use `node scripts/bump-version.mjs <X.Y.Z>`.
