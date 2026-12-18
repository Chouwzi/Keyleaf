# Keyleaf Phase 2 — Apple Ecosystem (macOS + iOS), Shared Desktop Rust Core & Android Modernization Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (or Swarm workers with independent `/differential-review` loop-until-clean). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver Keyleaf's Phase 2 Apple surfaces (**macOS Desktop App** over shared Rust/Tauri v2 `desktop-app/` + Swift `AudioTapBridge`, and **iOS Native Swift 6 / SwiftUI Thin Shell** in `apple-app/` over `WKWebView` + `LoopbackAssetAdapter` + `WebKitHostLink` + App Store Guideline 4.2/4.8 native capabilities), paired `web-canvas` `TauriHostLink`/`WebKitHostLink` adapters, path-filtered `macos-15` CI verification, and Android Gradle/dependency modernization — all strictly over the frozen Phase 1A 4-frame `HostLink` contract (`<= 25` files/PR).

**Architecture:** `web-canvas` remains the single shared UI across all 5 platforms, gaining two thin transport adapters (`TauriHostLink` and `WebKitHostLink`) with zero changes to hot UI files (`WorkspaceShell.tsx`, `LivingEditor.tsx`, `types.ts`). On Desktop, a single Cargo workspace (`desktop-app/`) hosts OS-agnostic `desktop-core` (~85–90% shared between macOS and Windows: 4-frame `HostLink`, base-62 `FractionalIndex`, bundled SQLite FTS5 with Vietnamese `đ/Đ -> d/D` folding, RFC 7845 Ogg/Opus framing & 80 ms seek pre-roll, fail-closed `CredentialVault`, and `PcmInputPort`) coupled to a ~180-LOC macOS Swift static library (`AudioTapBridge.swift`, `AudioHardwareCreateProcessTap` + silent-frame TCC watchdog) and Tauri v2 shell (`desktop-tauri`, `direct-updater` feature flag). On iOS, `apple-app/` pairs a pure Swift 6 core package (`KeyleafCore`: 4-frame `HostLink` golden-vector `Codable`, `LoopbackAssetAdapter` on `127.0.0.1:<port>/<token>/`, `OggRangeBisection` HTTP Range seeker, `GRDB`/SQLite FTS5 Vietnamese store, fail-closed Keychain vault) with a SwiftUI `WKWebView` thin shell (`contentInsetAdjustmentBehavior = .never`, `bounces = false`) and App Store 4.2/4.8 extensions (`ActivityKit` Live Activities/Dynamic Island, iOS 18 `ControlWidget` + `AudioRecordingIntent`, Share Extension, `CoreSpotlight`, Haptics, Sign in with Apple).

**Architecture Diagram:**

```mermaid
flowchart LR
    subgraph WebUI["web-canvas (Frozen UI Facets)"]
        HR["HostRuntime + ProjectionCore"]
        THL["TauriHostLink (invoke + Channel)"]
        WHL["WebKitHostLink (WKScriptMessageHandlerWithReply + callAsyncJavaScript)"]
        HR --> THL & WHL
    end

    subgraph Desktop["desktop-app/ (macOS + Windows Shared Rust)"]
        DT["desktop-tauri (Tauri v2, TrayIcon, direct-updater feature)"]
        DC["desktop-core (HostLinkRouter, SQLite FTS5 vi, Ogg/Opus, CredentialVault)"]
        AT["macos-audio-tap (AudioTapBridge.swift @_cdecl + TCC watchdog)"]
        THL --> DT --> DC
        AT -->|PcmInputPort| DC
    end

    subgraph AppleIOS["apple-app/ (iOS Swift 6 Thin Shell)"]
        LA["LoopbackAssetAdapter (NWListener 127.0.0.1/<token>/)"]
        WK["WebCanvasView (WKWebView Single Inset Seam)"]
        KC["KeyleafCore (HostLinkRouter, OggRangeBisection, SQLite FTS5 vi, KeychainVault)"]
        EXT["App Store 4.2/4.8 (ActivityKit, ControlWidget, ShareExt, Spotlight, Apple Sign-In)"]
        LA --> WK
        WHL --> WK --> KC
        EXT --> KC
    end
```

**Tech Stack:** TypeScript 5.9 / React 19 / Vitest (`web-canvas`), Rust `>= 1.92` edition 2024 / Cargo (`serde`, `serde_json`, `rusqlite` bundled FTS5, `keyring`, `tauri` v2), Swift `6.0` strict concurrency (`Network.framework`, `WebKit`, `AVFoundation`, `ActivityKit`, `WidgetKit`, `AppIntents`, `CoreSpotlight`, `AuthenticationServices`, `SQLite3`/GRDB), Android Kotlin `2.2.21` / Gradle (`android-app/`), GitHub Actions (`ubuntu-latest` + path-filtered `macos-15`).

**Spec:** [2026-12-06-multi-platform-architecture-design.md](file:///e:/Projects/VoiceNote/docs/superpowers/specs/2026-12-06-multi-platform-architecture-design.md), [ADR-002](file:///e:/Projects/VoiceNote/docs/adr/ADR-002-hybrid-cb-host-seam-and-meet-captions.md), [ADR-003](file:///e:/Projects/VoiceNote/docs/adr/ADR-003-hosted-note-synthesis-and-server-rebalance.md).

## Global Constraints

- **Vertical Slice PR Cap:** Strictly `<= 25` changed files per PR targeting `develop`; zero direct commits/pushes to `main`/`develop`; Conventional Commits; fresh `node scripts/verify.mjs` + independent `/differential-review` (0 Critical/High/Medium/Important) + green GitHub `CI Gate` before squash-merge.
- **Zero Hot-File Collisions:** Do NOT touch `WorkspaceShell.tsx`, `LivingEditor.tsx`, `SettingsDialog.tsx`, `tokens.css`, `editor.css`, or `contracts/` wire schemas while teammates work on open PRs.
- **Wire-Contract Parity:** Both Rust (`desktop-core`) and Swift 6 (`KeyleafCore`) MUST validate 100% of `validFrames` AND reject 100% of `invalidFrames` in `contracts/golden-vectors/host-link-v2.json`.
- **Rust Floor & Security:** Rust `>= 1.92` / edition `2024`; NEVER depend on `audiopus` (`RUSTSEC-2026-0150`); `direct-updater` Cargo feature MUST be disabled for Microsoft Store MSIX builds and enabled for macOS `.dmg` / Windows NSIS; macOS v1 MUST be non-sandboxed Developer ID (no App Sandbox) so `AudioHardwareCreateProcessTap` works.
- **Canonical Audio & SQLite Standards:** RFC 7845 Ogg/Opus (`16 kHz mono`, `22 kbps VBR`, `20 ms`, `DTX=0`, `80 ms` seek pre-roll, NO `.ogg.idx` sidecar); SQLite FTS5 `unicode61 remove_diacritics 2 tokenchars '_:#+-'` + Vietnamese `đ/Đ -> d/D` normalization triggers; base-62 `FractionalIndex` (`0-9A-Za-z`, `MID_CHAR = 'V'`, zero local full-lecture rebalance).
- **Zero Raw Secrets & Strict Inset Seams:** Zero raw secrets in WebView DOM, `VaultProjection`, or logs; fail-closed OS vaults (`Keychain` / `Credential Manager`); iOS `WKWebView` sets `scrollView.contentInsetAdjustmentBehavior = .never` + `bounces = false` and enforces `isMainFrame == true` + loopback origin pinning.
- **UX & Copy Invariants:** Zero emojis, zero banned internal jargon (`VAD`, `SQLite`, `TipTap`, `ProseMirror`, `Outbox`) in any user-facing macOS/iOS string (including Live Activities, ControlWidget, and Share Extension).
- **CI Cost Control:** `macos-15` CI jobs MUST be path-filtered to run ONLY when `desktop-app/`, `apple-app/`, or `contracts/` change (plus `workflow_dispatch` / `release/*`).
- **Version Lockstep:** Register `desktop-app/Cargo.toml` (`toml`) and `apple-app/Config/Version.xcconfig` (`xcconfig`) at `1.5.0` once created so `scripts/bump-version.mjs` and `scripts/verify.mjs` enforce lockstep across all surfaces.

## Review Focus

1. **Loopback Token & Path-Traversal Leak (`LoopbackAssetAdapter.swift` — Slice 2.3):** A local rogue process on iOS attempting `GET /<wrong-token>/index.html`, `GET /<token>/../../etc/passwd`, or non-`127.0.0.1` Host header must receive `403`/`404` using constant-time token comparison and canonicalized path containment; pinned in `LoopbackAssetAdapterTests`.
2. **macOS Silent-Frame TCC Denial Trap (`AudioTapBridge.swift` — Slice 2.2):** On macOS 14.2+, revoked Screen/System Audio Recording permission delivers valid all-zero PCM buffers instead of an immediate error; the watchdog must detect consecutive silent buffers beyond threshold while the tap is running and emit `PERMISSION_DENIED` without panicking or leaking buffers; pinned in `AudioTapBridgeTests`.
3. **Ogg HTTP Range Bisection Crash-Truncated & Pre-Roll Clamping (`OggRangeBisection.swift` & `desktop-core/src/audio.rs` — Slices 2.1, 2.3):** Seeking near `0 ms`, past `durationMs`, or on a crash-truncated `.ogg` stream lacking EOS must clamp pre-roll to `>= 0 ms`, converge within bounded iterations (`<= 12`), and return the closest prior Ogg page boundary instead of looping infinitely or panicking; pinned in `audio.rs` tests and `OggRangeBisectionTests`.
4. **Partial-Secret Merge & Vault Corruption Across Native Hosts (`vault.rs` & `KeychainVault.swift` — Slices 2.1, 2.3):** Omitted `writeOnlySecrets` fields must preserve stored credentials, explicit `null` must clear only that key, `VaultProjection` serialization must NEVER contain secret substrings, and a corrupted/unreadable keychain item must surface `vaultStatus = "corrupted"` while preserving non-secret `StudioPreferences`; pinned in `vault.rs` tests and `KeychainVaultTests`.
5. **WebKit & Tauri Transport Origin/Frame-Injection & Disposal Safety (`tauriHostLink.ts`, `webkitHostLink.ts`, `WebCanvasView.swift` — Slices 2.0, 2.4):** Malformed frames from native bridges must be dropped by `parseHostToWebFrame`, `dispose()` must detach global callbacks/listeners with zero stale memory leaks, and iOS `WKWebView` must reject subframe messages (`!message.frameInfo.isMainFrame`) and untrusted origins while routing external links to `SFSafariViewController`; pinned in `tauriHostLink.test.ts`, `webkitHostLink.test.ts`, and `WebViewPolicyTests`.

---

## Vertical PR Slice Map

### Slice 2.0 (`feature/phase-2-web-hostlinks-and-apple-ci`, ~10 files) — Completed (PR `#36`, `56bd4ab`)
**Files:**
- Create: `web-canvas/src/bridge-client/tauriHostLink.ts`
- Create: `web-canvas/src/bridge-client/tauriHostLink.test.ts`
- Create: `web-canvas/src/bridge-client/webkitHostLink.ts`
- Create: `web-canvas/src/bridge-client/webkitHostLink.test.ts`
- Modify: `web-canvas/src/bridge-client/hostRuntime.ts` (wire `hasWebKitHostLink` & `hasTauriHostLink` into `createDefaultHostRuntime`)
- Modify: `web-canvas/src/bridge-client/index.ts` (export `TauriHostLink`, `hasTauriHostLink`, `WebKitHostLink`, `hasWebKitHostLink`)
- Modify: `.github/workflows/ci.yml` (add path-filtered `desktop` and `apple` surface detection + `ubuntu-latest` Rust and `macos-15` Swift/Rust jobs wired cleanly into `CI Gate`)
- Modify: `scripts/verify.mjs` (support optional `--desktop` / `--apple` check flags without slowing default runs)

**Interfaces:**
- Consumes: `HostLink`, `IntentRequest`, `HostToWebFrame`, `parseHostToWebFrame` from `web-canvas/src/bridge-client/hostLink.ts`.
- Produces:
  - `hasTauriHostLink(targetWindow?: Window): boolean` and `class TauriHostLink implements HostLink` invoking `host_intent` command and listening on Tauri channel/event stream (`keyleaf://host-frame`).
  - `hasWebKitHostLink(targetWindow?: Window): boolean` and `class WebKitHostLink implements HostLink` posting JSON via `window.webkit.messageHandlers.keyleafHostLink.postMessage(json)` (`Promise<string>` reply) and receiving inbound frames via `window.__keyleafWebKitHostLinkReceive(raw: string)`.

- [x] **Step 1:** Write failing unit tests in `tauriHostLink.test.ts` and `webkitHostLink.test.ts` covering detection, `notebook.ready` single-send deduplication, `IntentReply` resolution, `StatePatch`/`TelemetryFrame` streaming, malformed-frame dropping, and `dispose()` cleanup.
- [x] **Step 2:** Run `vitest run src/bridge-client/tauriHostLink.test.ts src/bridge-client/webkitHostLink.test.ts` and confirm RED.
- [x] **Step 3:** Implement `tauriHostLink.ts`, `webkitHostLink.ts`, wire detection in `hostRuntime.ts` (Android -> WebKit iOS -> Tauri Desktop -> BrowserLive -> InMemory), export from `index.ts`.
- [x] **Step 4:** Add path-filtered `desktop` / `apple` CI jobs in `.github/workflows/ci.yml` (skipping cleanly when `desktop-app/` or `apple-app/` do not exist yet or are untouched) and `--desktop`/`--apple` hooks in `scripts/verify.mjs`.
- [x] **Step 5:** Run `node scripts/verify.mjs --all --check-gitflow` -> PASS; commit and hand off to `@code-verifier` for `/differential-review`.

---

### Slice 2.1 (`feature/phase-2-desktop-rust-core`, ~16 files) — Completed (PR `#37`, `b108c0e`)
**Files:**
- Create: `desktop-app/Cargo.toml` (Cargo workspace, edition `2024`, `version = "1.5.0"`, `rust-version = "1.92"`)
- Create: `desktop-app/AGENTS.md` (scoped surface guide)
- Create: `desktop-app/crates/desktop-core/Cargo.toml` (`serde`, `serde_json`, `rusqlite` `bundled`, `thiserror`)
- Create: `desktop-app/crates/desktop-core/src/lib.rs`
- Create: `desktop-app/crates/desktop-core/src/host_link.rs` (4-frame `HostLink` types + strict validator matching `contracts/seam/*.schema.json`)
- Create: `desktop-app/crates/desktop-core/src/fractional_index.rs` (base-62 `0-9A-Za-z`, `MID_CHAR = 'V'`, zero local rebalance)
- Create: `desktop-app/crates/desktop-core/src/storage.rs` (`StorageSyncEngine`, SQLite WAL + FTS5 `unicode61 remove_diacritics 2 tokenchars '_:#+-'` + Vietnamese `đ/Đ -> d/D` triggers + `user_locked` CAS + `StudioPreferences`)
- Create: `desktop-app/crates/desktop-core/src/audio.rs` (`PcmInputPort` trait, RFC 7845 Ogg page parser/muxer + 80 ms pre-roll granule bisection seek, energy/VAD frame gate, `PlaybackEngine` keyed by `lecture_id`)
- Create: `desktop-app/crates/desktop-core/src/vault.rs` (`SecretStore` trait, fail-closed `CredentialVault`, partial-secret merge, redacted `VaultProjection`)
- Create: `desktop-app/crates/desktop-core/src/router.rs` (4-domain `HostLinkRouter` + `TelemetrySink`)
- Create: `desktop-app/crates/desktop-core/tests/golden_vectors.rs` (loads `../../../contracts/golden-vectors/host-link-v2.json` and validates ALL `validFrames` + rejects ALL `invalidFrames`)
- Modify: `scripts/hooks/gitflow-rules.mjs` (register `desktop-app/Cargo.toml` in `VERSION_FILES` using existing `toml` parser!)
- Modify: `scripts/harness.test.mjs` (verify 6-file version lockstep including `desktop-app/Cargo.toml`)

**Interfaces:**
- Consumes: `contracts/seam/*.schema.json` and `contracts/golden-vectors/host-link-v2.json`.
- Produces: `desktop_core::{HostLinkRouter, PcmInputPort, PcmFrame, CaptureSourceDescriptor, StorageSyncEngine, CredentialVault, SecretStore, PlaybackEngine, HostToWebFrame, IntentRequest, FractionalIndex}`.

- [x] **Step 1:** Scaffold `desktop-app/Cargo.toml`, `desktop-core/Cargo.toml`, and failing `tests/golden_vectors.rs` loading `contracts/golden-vectors/host-link-v2.json`.
- [x] **Step 2:** Implement `host_link.rs`, `fractional_index.rs`, `storage.rs`, `audio.rs`, `vault.rs`, `router.rs` with unit tests covering all Review Focus cases (Vietnamese `đ/Đ` FTS5 search, `user_locked` preservation, partial-secret merge & corruption preservation, truncated-Ogg seek clamping + 80 ms pre-roll, `UNSUPPORTED_CAPABILITY` on `notebook.runAssistant`).
- [x] **Step 3:** Register `desktop-app/Cargo.toml` (`1.5.0`) in `VERSION_FILES`.
- [x] **Step 4:** Verify locally: `cargo test --manifest-path desktop-app/Cargo.toml`, `cargo clippy --manifest-path desktop-app/Cargo.toml --all-targets -- -D warnings`, and `node scripts/verify.mjs --harness --check-gitflow` -> PASS.
- [x] **Step 5:** Commit and hand off to `@code-verifier` for `/differential-review` + CI (`ubuntu-latest` + `macos-15` Rust!).

---

### Slice 2.2 (`feature/phase-2-macos-audiotap-and-tauri-shell`, ~18 files) — Completed (PR `#39`, `4af5936`)
**Files:**
- Create: `desktop-app/macos-audio-tap/Package.swift` (`swift-tools-version: 6.0`, macOS 14.2+ static library `AudioTapBridge`)
- Create: `desktop-app/macos-audio-tap/Sources/AudioTapBridge/AudioTapBridge.swift` (`public @_cdecl` C-ABI `keyleaf_audio_tap_*`, `AudioHardwareCreateProcessTap` adapter, silent-frame TCC watchdog emitting `PERMISSION_DENIED`)
- Create: `desktop-app/macos-audio-tap/Sources/AudioTapBridge/include/audio_tap_bridge.h`
- Create: `desktop-app/macos-audio-tap/Tests/AudioTapBridgeTests/AudioTapBridgeTests.swift` (watchdog trigger/reset, lifecycle safety, null-pointer guards)
- Create: `desktop-app/crates/desktop-shell/Cargo.toml` (Rust shell crate integrating `desktop-core` + `direct-updater` Cargo feature + macOS Keychain/Win Credential adapter + Tauri command/channel contract + Ed25519 updater manifest verifier)
- Create: `desktop-app/crates/desktop-shell/src/lib.rs`, `src/commands.rs`, `src/macos_tap.rs`, `src/updater.rs`, `src/keychain.rs`, `src/tray.rs`
- Create: `desktop-app/src-tauri/tauri.conf.json`, `desktop-app/src-tauri/Info.plist`, `desktop-app/src-tauri/Entitlements.plist` (non-sandboxed Developer ID for CoreAudio Process Tap)
- Create: `desktop-app/packaging/macos/keyleaf.rb` (Homebrew Cask template) and `desktop-app/packaging/macos/notarize-dmg.sh` (Universal2 `.dmg` build + notarization script)
- Modify: `desktop-app/Cargo.toml` (add `crates/desktop-shell` workspace member)
- Modify: `desktop-app/AGENTS.md` (document macOS AudioTapBridge + `direct-updater` feature matrix)

**Interfaces:**
- Consumes: `desktop_core::{HostLinkRouter, PcmInputPort, CredentialVault, SecretStore}` and C ABI from `audio_tap_bridge.h`.
- Produces: `desktop_shell::{DesktopAppRuntime, handle_host_intent, UpdaterPolicy, verify_update_manifest}` and Swift C-ABI `keyleaf_audio_tap_{create,start,stop,destroy,poll_watchdog_status}`.

- [x] **Step 1:** Implement `desktop-app/macos-audio-tap/` Swift 6 package with `AudioTapBridge.swift`, C header, and `AudioTapBridgeTests.swift` (tested on real `macos-15` CI!).
- [x] **Step 2:** Implement `desktop-app/crates/desktop-shell/` wrapping `desktop-core` with `host_intent` dispatcher, `direct-updater` Cargo feature flag (`#[cfg(feature = "direct-updater")]` enabled for `.dmg`/NSIS, compiled out for Store MSIX!), `macos_tap.rs` FFI adapter + mock fallback for cross-OS unit tests, and unit tests for BOTH `--features direct-updater` and `--no-default-features`.
- [x] **Step 3:** Add Tauri v2 config (`tauri.conf.json`), non-sandboxed macOS `Info.plist`/`Entitlements.plist`, and macOS `.dmg` notarization + Homebrew Cask packaging files.
- [x] **Step 4:** Verify locally (`cargo test --workspace`, `cargo test --manifest-path desktop-app/Cargo.toml -p desktop-shell --no-default-features`, `cargo clippy --all-targets -- -D warnings`, `node scripts/verify.mjs --harness --check-gitflow`) AND confirm real `macos-15` CI runs `swift test` + `cargo test` -> PASS.
- [x] **Step 5:** Commit and hand off to `@code-verifier` for `/differential-review`.

---

### Slice 2.3 (`feature/phase-2-ios-keyleaf-core-swift6`, ~18 files) — Completed (PR `#40`, `e2467aa`)
**Files:**
- Create: `apple-app/Config/Version.xcconfig` (`MARKETING_VERSION = 1.5.0`, `CURRENT_PROJECT_VERSION = 1`)
- Create: `apple-app/AGENTS.md` (scoped Apple surface constitution)
- Create: `apple-app/KeyleafCore/Package.swift` (`swift-tools-version: 6.0`, macOS 14 / iOS 17+, strict concurrency)
- Create: `apple-app/KeyleafCore/Sources/KeyleafCore/HostLinkFrames.swift`
- Create: `apple-app/KeyleafCore/Sources/KeyleafCore/FractionalIndex.swift`
- Create: `apple-app/KeyleafCore/Sources/KeyleafCore/LoopbackAssetAdapter.swift` (`Network.framework` `NWListener` on `127.0.0.1:<port>/<csprng-token>/`, constant-time compare, canonical path containment, CSP/`nosniff`)
- Create: `apple-app/KeyleafCore/Sources/KeyleafCore/OggRangeBisection.swift` (RFC 7845 Ogg granule bisection over HTTP `Range`, 80 ms pre-roll, zero `.ogg.idx`)
- Create: `apple-app/KeyleafCore/Sources/KeyleafCore/KeyleafSQLiteStore.swift` (SQLite3 WAL, App Group ready, FTS5 `unicode61 remove_diacritics 2 tokenchars '_:#+-'` + Vietnamese `đ/Đ -> d/D` triggers, `user_locked` CAS, `StudioPreferences`)
- Create: `apple-app/KeyleafCore/Sources/KeyleafCore/KeychainVault.swift` (`SecretBackend` protocol + Security.framework `KeychainSecretBackend` `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, partial-secret merge, fail-closed `corrupted` status, zero raw secrets in `VaultProjection`)
- Create: `apple-app/KeyleafCore/Sources/KeyleafCore/HostLinkRouter.swift` (4-domain actor router + 15–30 Hz coalesced telemetry publisher)
- Create: `apple-app/KeyleafCore/Tests/KeyleafCoreTests/HostLinkContractTests.swift` (loads `../../../contracts/golden-vectors/host-link-v2.json` and validates ALL `validFrames` + rejects ALL `invalidFrames`!)
- Create: `apple-app/KeyleafCore/Tests/KeyleafCoreTests/LoopbackAssetAdapterTests.swift`
- Create: `apple-app/KeyleafCore/Tests/KeyleafCoreTests/OggRangeBisectionTests.swift`
- Create: `apple-app/KeyleafCore/Tests/KeyleafCoreTests/KeyleafSQLiteStoreTests.swift`
- Create: `apple-app/KeyleafCore/Tests/KeyleafCoreTests/KeychainVaultAndRouterTests.swift`
- Modify: `scripts/hooks/gitflow-rules.mjs` (register `apple-app/Config/Version.xcconfig` in `VERSION_FILES` using existing `xcconfig` parser!)
- Modify: `scripts/harness.test.mjs` (verify 7-file version lockstep)

**Interfaces:**
- Consumes: `contracts/seam/*.schema.json` and `contracts/golden-vectors/host-link-v2.json`.
- Produces: `KeyleafCore::{HostLinkRouter, LoopbackAssetAdapter, OggRangeBisection, KeyleafSQLiteStore, KeychainVault, FractionalIndex, IntentRequest, IntentReply, StatePatch, TelemetryFrame, LiveActivitySnapshot, WebViewNavigationPolicy}`.

- [x] **Step 1:** Create `apple-app/Config/Version.xcconfig`, `apple-app/AGENTS.md`, and `KeyleafCore` Swift 6 package manifest + `HostLinkContractTests.swift` validating every vector in `contracts/golden-vectors/host-link-v2.json`.
- [x] **Step 2:** Implement `HostLinkFrames.swift`, `FractionalIndex.swift`, `LoopbackAssetAdapter.swift`, `OggRangeBisection.swift`, `KeyleafSQLiteStore.swift`, `KeychainVault.swift`, and `HostLinkRouter.swift` with strict Swift 6 `Sendable` / actor isolation.
- [x] **Step 3:** Add comprehensive unit tests covering all Review Focus cases (constant-time loopback token + `..` traversal rejection, truncated Ogg seek + 80 ms pre-roll, Vietnamese `đ/Đ` FTS5 search, `user_locked` CAS, Keychain corruption preserving `StudioPreferences`, zero raw secret serialization).
- [x] **Step 4:** Register `apple-app/Config/Version.xcconfig` in `VERSION_FILES`; verify `node scripts/verify.mjs --harness --check-gitflow` locally AND verify real `swift test` passes 100% on GitHub Actions `macos-15` CI!
- [x] **Step 5:** Commit and hand off to `@code-verifier` for `/differential-review`.

---

### Slice 2.4 (`feature/phase-2-ios-thin-shell-and-extensions`, ~20 files) — Completed (PR `#43`, `0c24162`)
**Files:**
- Create: `apple-app/project.yml` (XcodeGen specification: `KeyleafIOS`, `KeyleafWidgetsExtension`, `KeyleafShareExtension`, shared App Group `group.com.keyleaf.shared`, `Config/Version.xcconfig`, Swift 6)
- Create: `apple-app/KeyleafCore/Sources/KeyleafCore/WebViewPolicy.swift` (pure testable navigation & message origin policy: main-frame loopback allowlist, external `https` -> SafariVC, subframe/unsafe scheme block)
- Create: `apple-app/KeyleafCore/Sources/KeyleafCore/NativeCapabilitiesModel.swift` (pure testable state/payload models for Live Activity, ControlWidget intent, Share Extension ingestion, and Spotlight indexing — verified by `swift test` on `macos-15`!)
- Create: `apple-app/KeyleafCore/Tests/KeyleafCoreTests/WebViewPolicyAndCapabilitiesTests.swift`
- Create: `apple-app/KeyleafIOS/App/KeyleafApp.swift` & `RootView.swift`
- Create: `apple-app/KeyleafIOS/Bridge/WebCanvasView.swift` (`WKWebView` with `scrollView.contentInsetAdjustmentBehavior = .never`, `bounces = false`, `WKScriptMessageHandlerWithReply` `keyleafHostLink`, `isMainFrame == true` + loopback origin check, 15–30 Hz coalesced `callAsyncJavaScript`, external links -> `SFSafariViewController`)
- Create: `apple-app/KeyleafIOS/Audio/IOSAudioCaptureEngine.swift` (`AVAudioSession` + `AVAudioEngine` + CoreML Silero VAD port + `libopus` encoder port + interruption/route-change recovery)
- Create: `apple-app/KeyleafIOS/Audio/IOSAudioPlaybackEngine.swift` (`AVAudioEngine` + `AVAudioUnitTimePitch` + `MPNowPlayingInfoCenter` + `OggRangeBisection` R2 remote seek)
- Create: `apple-app/KeyleafIOS/Native/KeyleafLiveActivity.swift` (`ActivityKit` Live Activities + Dynamic Island)
- Create: `apple-app/KeyleafIOS/Native/SpotlightIndexer.swift` (`CoreSpotlight` lecture indexing)
- Create: `apple-app/KeyleafIOS/Native/HapticsCoordinator.swift` (`UIImpactFeedbackGenerator` / `UINotificationFeedbackGenerator`)
- Create: `apple-app/KeyleafIOS/Native/AppleSignInCoordinator.swift` (`ASAuthorizationAppleIDProvider` per App Store Guideline 4.8)
- Create: `apple-app/KeyleafWidgets/KeyleafWidgetsBundle.swift`, `RecordingControlWidget.swift`, `AudioRecordingIntent.swift` (iOS 18 `ControlWidget` + synchronous `Activity.request` in `perform()`)
- Create: `apple-app/KeyleafShareExtension/ShareViewController.swift` (App Group inbox handoff)
- Create: `apple-app/KeyleafIOS/Info.plist` & `KeyleafIOS.entitlements` (App Group `group.com.keyleaf.shared`, Sign in with Apple, Audio background mode, `NSSupportsLiveActivities = true`)

**Interfaces:**
- Consumes: `KeyleafCore::{HostLinkRouter, LoopbackAssetAdapter, OggRangeBisection, KeyleafSQLiteStore, KeychainVault, WebViewNavigationPolicy, LiveActivitySnapshot, ShareInboxItem}`.
- Produces: Complete buildable iOS 17/18 thin shell + Widget/LiveActivity + Share Extension targets compiled on `macos-15` CI via `xcodegen` + `xcodebuild -sdk iphonesimulator CODE_SIGNING_ALLOWED=NO` (plus `swift test` for all policy/model tests!).

- [x] **Step 1:** Add `WebViewPolicy.swift`, `NativeCapabilitiesModel.swift`, and `WebViewPolicyAndCapabilitiesTests.swift` in `KeyleafCore` covering main-frame loopback pinning, subframe blocking, external Safari routing, Live Activity transitions, Share Extension file-type/size validation, and Spotlight zero-secret payloads.
- [x] **Step 2:** Implement `KeyleafIOS`, `KeyleafWidgets`, `KeyleafShareExtension`, entitlements, and `apple-app/project.yml` cleanly using `#if canImport(UIKit)` / availability guards (`@available(iOS 18.0, *)` for `ControlWidget`).
- [x] **Step 3:** Update `macos-15` Apple CI job (if needed) to run both `swift test` on `KeyleafCore` AND `xcodegen generate && xcodebuild build -sdk iphonesimulator CODE_SIGNING_ALLOWED=NO` so every SwiftUI / UIKit / WidgetKit / ActivityKit file compiles for real!
- [x] **Step 4:** Run `node scripts/verify.mjs --harness --check-gitflow` locally, confirm `macos-15` CI builds & tests pass 100%, and hand off to `@code-verifier` for `/differential-review`.

---

### Slice 2.5 (`chore/phase-2-modernization-ci-and-docs`, ~11 files) — Implemented (Ready for Final Verification & Review)
**Files:**
- Modify: `android-app/gradle/wrapper/gradle-wrapper.properties` & `android-app/gradle/libs.versions.toml` (and module `build.gradle.kts` files only as needed): evaluate & upgrade Android minor/patch dependencies and Gradle/AGP cleanly (verifying Kotlin `2.2.21` + KSP + Room `2.8.5` + NDK `27.0.12077973` + 16 KB ELF alignment + `:app:assembleDebug` + `:app:assembleRelease` R8 PASS both locally and in CI; if AGP 9.x breaks KSP/Room compatibility, keep verified latest AGP 8.13.x and record exact technical reason in spec/ADR).
- Modify: `AGENTS.md` (add `desktop-app/` and `apple-app/` rows to Repository Map while keeping strictly `<= 120` lines!)
- Modify: `docs/architecture/repo-map.md` (register `desktop-app/` and `apple-app/` surfaces, `TauriHostLink`/`WebKitHostLink`, and Phase 2 CI gates)
- Modify: `scripts/verify.mjs` (add `desktop-app/AGENTS.md` and `apple-app/AGENTS.md` to `DOC_FRESHNESS_FILES`)
- Modify: `docs/superpowers/specs/2026-12-06-multi-platform-architecture-design.md` (mark Phase 1A & Phase 2 milestones implemented)

- [x] **Step 1:** Test Android dependency/Gradle upgrade locally with Temurin `JAVA_HOME` + `OPUS_SOURCE_DIR`: run `node scripts/verify.mjs --all --cloud --desktop --apple --android --check-gitflow` AND `.\gradlew.bat :app:assembleDebug :app:assembleRelease --no-daemon --max-workers=2` + 16 KB ELF check!
- [x] **Step 2:** Update root `AGENTS.md` (`<= 120` lines), `docs/architecture/repo-map.md`, `scripts/verify.mjs` (`REQUIRED_AGENT_FILES`, `AGENT_DOCS_TO_LINT`, `--cloud`), `.github/workflows/ci.yml` (`cloud-backbone` job), 8-file lockstep (`cloud-backbone/package.json`), and spec status/verdict.
- [x] **Step 3:** Run full `node scripts/verify.mjs --all --cloud --desktop --apple --android --check-gitflow`, `node --test scripts/harness.test.mjs scripts/surface-guards.test.mjs`, `cargo test --manifest-path desktop-app/Cargo.toml --workspace`, and `cd cloud-backbone && bun test` -> PASS.
- [ ] **Step 4:** Commit and hand off to `@p2-verifier` and `@security-critic` for `/differential-review` + `/security-audit` + green CI Gate -> owner squash-merge.
