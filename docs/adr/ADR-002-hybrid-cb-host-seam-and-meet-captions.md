# ADR-002: Adopt Hybrid C+B Host Seam (4-Frame `HostLink`), Reject Custom `.ogg.idx`, and Wire `MEET_CAPTION_LINE`

- **Date:** 2026-12-06
- **Status:** Accepted (Implemented in Phase 1A.3)
- **Affects:** `web-canvas/src/bridge-client/`, `android-app/core-model/`, `android-app/app/src/main/kotlin/com/voicenote/app/bridge/`, `chrome-extension/sidepanel.js`, future `desktop-app/` and `apple-app/`

## Context

The current Host <-> `web-canvas` seam has fractured into a wide, shallow pass-through surface:
- `web-canvas/src/bridge-client/types.ts` (652 LOC) defines 31 wire envelopes hardcoded as `KotlinToWebMessage` / `WebToKotlinMessage`, parity-checked only by brittle comment-splitting regexes in `tests/e2e/helpers/android-runner.ts:448-567`.
- `web-canvas/src/bridge-client/transport.ts:47-58` bolts 12 optional direct-call methods (`polishLecture`, `askLectureQuestion`, `setCaptureMode`, `subscribeRefinementStatus`, etc.) implemented only by `BrowserLiveAdapter`.
- `NativeBridge` (630 LOC) forwards 38 methods, ignores `requestId` correlation (causing `BrowserLiveAdapter.ts:612` to hijack `ExportResult` for toasts), duplicates `user_locked` filtering already performed in storage and `LivingEditor`, and mixes 10–60 Hz `AudioStatus` / `PlaybackProgress` telemetry into monolithic `BridgeState`.
- `chrome-extension/sidepanel.js:142-156` posts `MEET_CAPTION_LINE` via `window.postMessage` to `web-canvas`, but zero listeners exist anywhere in `web-canvas/src/` (an orphaned sender-only seam).
- During multi-platform design, a custom `lecture_master.ogg.idx` seek-index sidecar was also evaluated for iOS remote R2 playback.

## Decision

1. **Adopt the Hybrid C+B Seam Architecture** across all 5 surfaces (Windows Tauri, Website Worker, Android WebView, macOS Tauri, iOS `WKWebView`) + In-Memory Test Adapter:
   - **External UI Seam (`HostRuntime` + `ProjectionCore` + 4 narrow view facets):** `web-canvas` interacts exclusively through `read`, `observe`, `submit`, and `attachEditor` backed by a pure in-process `ProjectionCore` (~300 LOC, zero I/O) owning optimistic `user_locked` protection, Vietnamese Telex/VNI `isComposingBlock` deferral, `intentId` correlation, and notice routing. Views receive narrow facets (`DocumentFacet`, `CaptureFacet`, `PlaybackFacet`, `VaultFacet`) so editor modules cannot touch credentials by type construction.
   - **Process Wire Seam (4-Frame `HostLink`):** Collapse 43+ flat envelopes into 4 canonical frames (`IntentRequest`, `IntentReply`, `StatePatch`, `TelemetryFrame`) specified in domain-split `contracts/seam/{notebook,capture,playback,vault}.schema.json` and verified by shared golden JSON round-trip fixtures across TS, Kotlin, Rust, and Swift.
   - **Host Backend Seam (4 Deep Modules):** Each native/worker host routes `HostLink` into `StorageSyncEngine` (`query`, `commitLocal`, `reconcileRemote`), `CapturePipeline` (OS audio behind raw `PcmInputPort`), `PlaybackEngine` (keyed by `lectureId`), and `CredentialVault` (partial-merge secrets, redacted flags only).
   - **Lean Capabilities:** Remove `nativePlayback` and `backgroundCapture` flags from UI; expose data-driven `captureSources: readonly CaptureSourceOption[]` on `CaptureFacet`.
2. **Close the Orphaned `MEET_CAPTION_LINE` Seam:** Subscribe to exact-origin-validated `MEET_CAPTION_LINE` messages inside the Browser/Extension `CapturePipeline` adapter (pinning a deterministic `"key"` in `chrome-extension/manifest.json` + env override `VITE_MEET_EXTENSION_ORIGIN` for production CWS ID). Captions stream into `TelemetryFrame(kind='caption')` and attach as speaker-attributed context hints to active audio-driven synthesis chunks (they do NOT trigger standalone caption-only synthesis when recording is idle), guarded by an end-to-end relay test.
3. **Reject `lecture_master.ogg.idx`:** A custom seek-index sidecar fails both the **deletion test** and the **one-adapter = hypothetical seam** rule (serves only Phase 2 iOS cold remote seeks, breaks on crash-truncated recordings, and adds R2 dual-object drift). All 5 surfaces keep pure RFC 7845 `.ogg` with standard bitrate-interpolated HTTP `Range` Ogg granule bisection.

## Consequences

- **Positive:** Deletes `NativeBridge` (630 LOC), `anchorStorage.ts`, `WebBridge.kt`'s 887-line switchboard, `ExportResult` toast hijacking, and 4-dev collisions on one monolithic `types.ts`; cuts per-platform adapter boilerplate across 5 OS hosts by ~70%; isolates 15–60 Hz telemetry from cold React renders.
- **Negative / Mitigation:** Requires a coordinated Phase 1A.3 lockstep PR updating Android `WebViewCompat.addWebMessageListener` and `web-canvas` `AndroidHostLink` together. Mitigated by running golden JSON round-trip contract tests on both Kotlin and TypeScript in CI.
