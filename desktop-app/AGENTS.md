---
description: Scoped Agent Rules for Keyleaf desktop-app (Shared Rust Core + Desktop Shell for macOS & Windows)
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

## Platform Seams & Distribution Policy
- **`PcmInputPort` Seam:** All OS-specific audio capture adapters (macOS CoreAudio Process Tap bridge and Windows WASAPI per-process loopback) implement `desktop_core::PcmInputPort`. Keep `desktop-core` free of platform FFI or OS UI dependencies.
- **`direct-updater` Cargo Feature Policy:** When desktop shell packaging is enabled, the `direct-updater` Cargo feature MUST be enabled for direct macOS Developer ID `.dmg` and Windows NSIS builds, and MUST be compiled out (`--no-default-features`) for Microsoft Store MSIX packages.
- **macOS Distribution:** macOS v1 targets non-sandboxed Developer ID notarized builds so `AudioHardwareCreateProcessTap` works without App Sandbox restrictions.

## Canonical Verification Commands
From repository root:
- Unit & golden-vector tests: `cargo test --manifest-path desktop-app/Cargo.toml --workspace`
- Strict lints: `cargo clippy --manifest-path desktop-app/Cargo.toml --all-targets -- -D warnings`
- Formatting check: `cargo fmt --manifest-path desktop-app/Cargo.toml --all -- --check`

## Hard Invariants
1. **Zero `unsafe` in `desktop-core`:** Preserve `#![forbid(unsafe_code)]` in `desktop-app/crates/desktop-core/src/lib.rs`.
2. **Banned Crates:** NEVER depend on `audiopus` (`RUSTSEC-2026-0150`).
3. **Zero Raw Secrets:** Never expose raw `apiKey` or `cfAccessClientSecret` in `VaultProjection`, logs, or `Debug` output.
4. **UX Copy Cleanliness:** All user-facing `userMessage` strings must remain free of emojis and banned internal jargon from `contracts/lexicon/ux-rules.json`.
5. **Version Lockstep:** Never hand-edit `version` in `desktop-app/Cargo.toml` independently; use `node scripts/bump-version.mjs <X.Y.Z>`.
