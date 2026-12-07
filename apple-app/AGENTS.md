---
description: Scoped Agent Rules for Keyleaf apple-app (iOS Swift 6 KeyleafCore Package, Thin Shell & Native Extensions)
---

# Keyleaf `apple-app/` — Agent Guide

Read root `AGENTS.md` first. These rules apply to every change inside `apple-app/`.

## Surface Layout & Core Seam
- `apple-app/Config/Version.xcconfig` — SemVer lockstep (`MARKETING_VERSION = 1.5.0`, `CURRENT_PROJECT_VERSION = 1`). Update only via `node scripts/bump-version.mjs <X.Y.Z>`.
- `apple-app/project.yml` — XcodeGen manifest generating `apple-app/KeyleafIOS.xcodeproj` with 3 Swift 6 (`SWIFT_STRICT_CONCURRENCY = complete`, iOS 17.0+) targets (`KeyleafIOS`, `KeyleafWidgetsExtension`, `KeyleafShareExtension`) linked against local `KeyleafCore` and `Config/Version.xcconfig`.
- `apple-app/KeyleafCore/Package.swift` — Pure Swift 6 (`swift-tools-version: 6.0`, `platforms: [.macOS(.v14), .iOS(.v17)]`) core library with zero third-party SPM dependencies:
  - `Sources/KeyleafCore/HostLinkFrames.swift`: Canonical 4-frame `HostLink` v2 `Sendable` + `Codable` types and strict validator matching `contracts/seam/{host-link,notebook,capture,playback,vault}.schema.json` and `contracts/golden-vectors/host-link-v2.json`.
  - `Sources/KeyleafCore/FractionalIndex.swift`: Base-62 `FractionalIndex` (`0-9A-Za-z`, `MID_CHAR = "V"`, zero local full-lecture rebalance per ADR-003).
  - `Sources/KeyleafCore/LoopbackAssetAdapter.swift`: `Network.framework` `NWListener` bound strictly to `127.0.0.1` (ephemeral port) behind a per-launch 256-bit CSPRNG hex token (`/<token>/...`), constant-time token compare, canonicalized path containment, strict `Host` check, and CSP/`nosniff` headers so `WKWebView` gets `window.isSecureContext === true`.
  - `Sources/KeyleafCore/OggRangeBisection.swift`: RFC 7845 Ogg/Opus parser (CRC-32, `OpusHead`, bounded `<= 256 KiB` multi-page `OpusTags`) and bitrate-interpolated HTTP `Range` bisection with 80 ms pre-roll (clamped `>= 0 ms`), `<= 12` iterations, crash-truncated no-EOS safety, and zero `.ogg.idx` sidecar per ADR-002.
  - `Sources/KeyleafCore/KeyleafSQLiteStore.swift`: SQLite3 WAL (`foreign_keys = ON`), App Group container support, FTS5 `unicode61 remove_diacritics 2 tokenchars '_:#+-'` with Vietnamese `đ/Đ -> d/D` folding triggers, `user_locked` preservation, plain `studio_preferences` & `endpoint_config`, and `sync_outbox` idempotency.
  - `Sources/KeyleafCore/KeychainVault.swift`: `SecretBackend` protocol + Security.framework `KeychainSecretBackend` (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, App Group access group support) + fail-closed `KeychainVault` with tri-state partial-secret merge and redacted `VaultProjection`.
  - `Sources/KeyleafCore/HostLinkRouter.swift`: 4-domain `actor HostLinkRouter` (`notebook`, `capture`, `playback`, `vault`) with monotonic per-domain generations and 15–30 Hz coalesced telemetry throttle (`minIntervalMs = 33`).
  - `Sources/KeyleafCore/WebViewPolicy.swift`: Pure fail-closed `WebViewNavigationPolicy`, `WebViewMessageOriginPolicy` (`isMainFrame == true` + exact loopback origin + launch token), and injection-safe `WebKitScriptBuilder` (`callAsyncJavaScript` structured arguments).
  - `Sources/KeyleafCore/NativeCapabilitiesModel.swift`: Pure `LiveActivitySnapshot`, `ControlWidgetRecordingRequest`, `ShareInboxValidator` (`.ogg`/`.m4a`/`.wav`/`.md`/`.txt`, `<= 256 MiB`, traversal/NUL rejection, `group.com.keyleaf.shared` inbox containment), non-secret `SpotlightPayloadBuilder`, and UX-audited `NativeCopyCatalog`.
- `apple-app/KeyleafIOS/` — SwiftUI `WKWebView` thin shell (`App/KeyleafApp.swift`, `App/RootView.swift`, `Bridge/WebCanvasView.swift`), `Audio/IOSAudioCaptureEngine.swift` (`AVAudioSession` + `AVAudioEngine` + `CoreMLVadPort` + `OpusEncoderPort`), `Audio/IOSAudioPlaybackEngine.swift` (`AVAudioEngine` + `AVAudioUnitTimePitch` + `MPNowPlayingInfoCenter` + `OggRangeBisection`), and `Native/` (`KeyleafLiveActivity.swift`, `SpotlightIndexer.swift`, `HapticsCoordinator.swift`, `AppleSignInCoordinator.swift`).
- `apple-app/KeyleafWidgets/` — WidgetKit bundle (`KeyleafWidgetsBundle.swift`), iOS 18 `ControlWidget` + `ActivityKit` Dynamic Island (`RecordingControlWidget.swift`), and `AudioRecordingIntent.swift` (invoking synchronous `Activity.request(...)` inside `perform()`).
- `apple-app/KeyleafShareExtension/` — App Store Guideline 4.2 Share Extension (`ShareViewController.swift`) validating shared audio/note files via `ShareInboxValidator` into `group.com.keyleaf.shared`.

## iOS Thin Shell & App Group Invariants
- **Single Inset Seam:** `WKWebView` MUST set `scrollView.contentInsetAdjustmentBehavior = .never` and `scrollView.bounces = false` so `web-canvas` owns safe-area padding with zero double inset.
- **Origin & Frame Pinning:** `WKWebView` message handlers MUST verify `message.frameInfo.isMainFrame == true`, loopback origin (`http://127.0.0.1:<port>`), and launch token in `frameInfo.request.url` (rejecting untrusted origins with `PERMISSION_DENIED`); route external `https://` links to `SFSafariViewController` and block subframes/unsafe schemes.
- **Shared App Group:** App, Widget/ControlWidget, Live Activity, and Share Extension share `group.com.keyleaf.shared` for SQLite WAL storage, ControlWidget handoff, and validated `ShareInbox` ingestion.

## Canonical Verification Commands
From repository root (on macOS / `macos-15` CI):
- Unit & golden-vector tests: `swift test --package-path apple-app/KeyleafCore`
- iOS Simulator build: `xcodegen generate --spec apple-app/project.yml && xcodebuild build -project apple-app/KeyleafIOS.xcodeproj -scheme KeyleafIOS -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO`
- Cross-surface harness check: `node scripts/verify.mjs --harness --apple --check-gitflow`

## Hard Invariants
1. **Strict Swift 6 Concurrency:** Zero data-race warnings; prefer `Sendable` value types, `@MainActor`, and `actor`; use `@unchecked Sendable` ONLY when all mutable state is guarded by `NSLock` or a dedicated serial queue.
2. **Zero Raw Secrets:** Never expose raw `apiKey`, `cfAccessClientSecret`, or Apple Sign-In tokens in `VaultProjection`, Spotlight payloads, Live Activity attributes, Share Inbox manifests, logs, `description`, or `debugDescription`.
3. **UX Copy Cleanliness:** All user-facing strings (`HostLinkMessages`, `NativeCopyCatalog`, Live Activities, ControlWidget, Share Extension, and `Info.plist` usage descriptions) must remain free of emojis and banned internal jargon from `contracts/lexicon/ux-rules.json`.
4. **Version Lockstep:** Never hand-edit `MARKETING_VERSION` in `apple-app/Config/Version.xcconfig` independently; use `node scripts/bump-version.mjs <X.Y.Z>`.
