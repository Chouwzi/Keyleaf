---
description: Scoped Agent Rules for Keyleaf desktop-app (Shared Rust Core + Windows/macOS Desktop Shells)
---

# Keyleaf `desktop-app/` — Agent Guide

Read root `AGENTS.md` first. These rules apply to every change inside `desktop-app/`.

## Workspace Layout & Shared Seam
- `desktop-app/Cargo.toml` — Cargo workspace (`resolver = "3"`, `edition = "2024"`, `rust-version = "1.92"`, lockstep `version = "1.5.0"`).
- `desktop-app/crates/desktop-core/` — OS-agnostic Rust core (~85–90% shared between macOS and Windows):
  - `src/host_link.rs`: Canonical 4-frame `HostLink` v2 types and strict validator matching `contracts/seam/{host-link,notebook,capture,playback,vault}.schema.json` and `contracts/golden-vectors/host-link-v2.json`.
  - `src/fractional_index.rs`: Base-62 `FractionalIndex` (`0-9A-Za-z`, `MID_CHAR = 'V'`, zero local full-lecture rebalance per ADR-003).
  - `src/storage.rs`: `StorageSyncEngine` on bundled SQLite (`WAL`, `foreign_keys = ON`, FTS5 `unicode61 remove_diacritics 2 tokenchars '_:#+-'` with Vietnamese `đ/Đ -> d/D` triggers, `user_locked` preservation, plain `studio_preferences` & `endpoint_config`, and `sync_outbox` idempotency).
  - `src/audio.rs`: `PcmInputPort` capture seam, RFC 7845 Ogg/Opus page parser/muxer, 80 ms pre-roll bitrate-interpolated seek (zero `.ogg.idx` sidecar per ADR-002), RMS dB speech energy gate, and lecture-keyed `PlaybackEngine`.
  - `src/vault.rs`: `SecretStore` trait and fail-closed `CredentialVault` with partial-secret merge and redacted `VaultProjection`.
  - `src/router.rs`: 4-domain `HostLinkRouter` (`notebook`, `capture`, `playback`, `vault`) and `TelemetrySink`.
- `desktop-app/crates/desktop-shell/` — Cross-platform desktop shell runtime (compiles cleanly on Windows, Ubuntu, and macOS without GTK/WebKit2GTK system packages):
  - `src/commands.rs`: `DesktopAppRuntime` & `MainWindowEmitter` enforcing strict `"main"` window pinning (`handle_host_intent` rejects any non-`"main"` caller with `PERMISSION_DENIED`; outbound `StatePatch`/`TelemetryFrame` target `"main"` only).
  - `src/windows_wasapi.rs`: Windows WASAPI `PcmInputPort` (`mic_default`, `system_loopback`, per-process `app_loopback:<pid>`), bounded PCM ring buffer, `48 kHz -> 16 kHz` mono normalization, and HRESULT error mapping.
  - `src/macos_tap.rs`: macOS CoreAudio Process Tap `PcmInputPort` (`mic_default`, `macos_process_tap`) matching `audio_tap_bridge.h` C-ABI statuses and translating `KEYLEAF_AUDIO_TAP_TCC_SILENT_FRAME_DENIED` to `AudioError::PermissionDenied`.
  - `src/keychain.rs`: OS credential store seam (`KeychainSecretStore`, `CredentialTarget` namespace `"com.keyleaf.desktop"`) failing closed with zero secret leakage in `Debug`.
  - `src/updater.rs`: `UpdaterPolicy::from_build()` and `#[cfg(feature = "direct-updater")]` HTTPS/SemVer/SHA-256/Ed25519 manifest validator (`DenyAllVerifier` fail-closed default).
  - `src/tray.rs`: `TrayState` & `TrayMenuModel` derived from `CaptureState`, omitting update actions when `--no-default-features` is active.
- `desktop-app/macos-audio-tap/` — Swift 6 static library (`Package.swift`, `Sources/AudioTapBridge/include/audio_tap_bridge.h`, `Sources/AudioTapBridge/AudioTapBridge.swift`, `Tests/AudioTapBridgeTests/AudioTapBridgeTests.swift`) wrapping macOS 14.2+ `AudioHardwareCreateProcessTap` + Silent-Frame TCC Watchdog over a thread-safe C-ABI handle registry.
- `desktop-app/src-tauri/` — Tauri v2 configuration (`tauri.conf.json` with `withGlobalTauri: false` and strict CSP), least-privilege `capabilities/main-capability.json` (`windows: ["main"]`, zero `allow-emit`), and non-sandboxed macOS `Info.plist` / `Entitlements.plist`.
- `desktop-app/packaging/` — Distribution manifests (`macos/keyleaf.rb`, `macos/notarize-dmg.sh`, `windows/AppxManifest.msix.xml`, `windows/winget.yaml`).

## Platform Seams & Distribution Policy
- **`PcmInputPort` Seam:** All OS-specific audio capture adapters (macOS CoreAudio Process Tap bridge and Windows WASAPI per-process loopback) implement `desktop_core::PcmInputPort`. Keep `desktop-core` free of platform FFI or OS UI dependencies.
- **`direct-updater` Cargo Feature Matrix:**
  - Direct macOS Developer ID `.dmg` and Windows NSIS/WinGet builds use default features (`--features direct-updater`, `UpdaterPolicy::Enabled`).
  - Microsoft Store MSIX builds MUST compile with `--no-default-features` (`UpdaterPolicy::DisabledForStore`), compiling out all update manifest code per Microsoft Store Policies 10.2.2–10.2.10.
- **macOS Distribution:** macOS v1 targets non-sandboxed Developer ID notarized builds (`Entitlements.plist` MUST NOT enable `com.apple.security.app-sandbox`) so `AudioHardwareCreateProcessTap` works without App Sandbox restrictions.
- **Window & Event Isolation:** NEVER broadcast global Tauri events (`app.emit`). All outbound `StatePatch`/`TelemetryFrame` pushes MUST target window label `"main"` (`emit_to("main", ...)` or main-window `ipc::Channel`), and `main-capability.json` MUST remain locked to `"windows": ["main"]` with `withGlobalTauri: false`.

## Canonical Verification Commands
From repository root:
- Workspace unit & integration tests: `cargo test --manifest-path desktop-app/Cargo.toml --workspace`
- Store MSIX (`direct-updater` disabled) tests: `cargo test --manifest-path desktop-app/Cargo.toml -p desktop-shell --no-default-features`
- Strict lints (default & Store builds):
  - `cargo clippy --manifest-path desktop-app/Cargo.toml --all-targets -- -D warnings`
  - `cargo clippy --manifest-path desktop-app/Cargo.toml -p desktop-shell --no-default-features --all-targets -- -D warnings`
- Formatting check: `cargo fmt --manifest-path desktop-app/Cargo.toml --all -- --check`
- macOS Swift 6 AudioTapBridge tests (on macOS 14.2+ / `macos-15` CI): `swift test --package-path desktop-app/macos-audio-tap`

## Hard Invariants
1. **Strict `unsafe` Boundary:** Preserve `#![forbid(unsafe_code)]` in `desktop-app/crates/desktop-core/src/lib.rs` and `#![deny(unsafe_code)]` in `desktop-app/crates/desktop-shell/src/lib.rs`.
2. **Banned Crates:** NEVER depend on `audiopus` (`RUSTSEC-2026-0150`).
3. **Zero Raw Secrets:** Never expose raw `apiKey` or `cfAccessClientSecret` in `VaultProjection`, logs, or `Debug` output.
4. **UX Copy Cleanliness:** All user-facing `userMessage`, tray, and plist strings must remain free of emojis and banned internal jargon from `contracts/lexicon/ux-rules.json`.
5. **Version Lockstep:** Never hand-edit `version` in `desktop-app/Cargo.toml` independently; use `node scripts/bump-version.mjs <X.Y.Z>`.
