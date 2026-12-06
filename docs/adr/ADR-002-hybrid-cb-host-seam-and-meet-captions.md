# ADR-002: Adopt Hybrid C+B Host Seam (4-Frame `HostLink`), Reject Custom `.ogg.idx`, and Wire `MEET_CAPTION_LINE`

- **Date:** 2026-12-06
- **Status:** Accepted (Contracts Defined in Phase 1A.3; DataStore-Tink Vault & Redacted HydrateState Shipped in PR #23; 4-Frame HostLink & MEET_CAPTION_LINE Listener Pending Phase 1B)
- **Affects:** `web-canvas/src/bridge-client/`, `android-app/core-model/`, `android-app/app/src/main/kotlin/com/voicenote/app/bridge/`, `chrome-extension/sidepanel.js`, future desktop and Apple apps

## Context

The v1 Host <-> `web-canvas/` seam fractured into a wide, shallow pass-through surface:
- `web-canvas/src/bridge-client/types.ts` defines flat wire envelopes hardcoded as `KotlinToWebMessage` / `WebToKotlinMessage`, parity-checked in `tests/e2e/helpers/android-runner.ts` alongside shared contract vectors.
- `web-canvas/src/bridge-client/transport.ts` bolts optional direct-call methods (`polishLecture`, `askLectureQuestion`, `setCaptureMode`, `subscribeRefinementStatus`, etc.) implemented only by `web-canvas/src/bridge-client/live-browser/browserLiveAdapter.ts`.
- `web-canvas/src/bridge-client/nativeBridge.ts` forwards dozens of methods, lacks unified `requestId` correlation (leading `web-canvas/src/bridge-client/live-browser/browserLiveAdapter.ts` to overload `ExportResult` for toasts), duplicates `user_locked` filtering already performed in storage and `LivingEditor`, and mixes high-frequency `AudioStatus` / `PlaybackProgress` telemetry into monolithic `BridgeState`.
- `chrome-extension/sidepanel.js` posts `MEET_CAPTION_LINE` via `window.postMessage` to `web-canvas/`, while the browser capture adapter listener remains to be wired in Phase 1B.
- During multi-platform design, a custom `lecture_master.ogg.idx` seek-index sidecar was also evaluated for iOS remote R2 playback.

## Decision

1. **Adopt the Hybrid C+B Seam Architecture** across all 5 target surfaces (Windows Tauri, Website Worker, Android WebView, macOS Tauri, iOS `WKWebView`) + In-Memory Test Adapter:
   - **External UI Seam (`HostRuntime` + `ProjectionCore` + 4 narrow view facets):** `web-canvas/` interacts exclusively through `read`, `observe`, `submit`, and `attachEditor` backed by a pure in-process `ProjectionCore` (zero I/O) owning optimistic `user_locked` protection, Vietnamese Telex/VNI `isComposingBlock` deferral, `intentId` correlation, and notice routing. Views receive narrow facets (`DocumentFacet`, `CaptureFacet`, `PlaybackFacet`, `VaultFacet`) so editor modules cannot touch credentials by type construction.
   - **Process Wire Seam (4-Frame `HostLink`):** Collapse flat envelopes into 4 canonical frames (`IntentRequest`, `IntentReply`, `StatePatch`, `TelemetryFrame`) specified in `contracts/seam/host-link.schema.json` and domain-split `contracts/seam/{notebook,capture,playback,vault}.schema.json`, verified by shared golden JSON round-trip fixtures (`contracts/golden-vectors/host-link-v2.json`) across TS, Kotlin, Rust, and Swift.
   - **Host Backend Seam (4 Deep Modules):** Each native/worker host routes `HostLink` into `StorageSyncEngine` (`query`, `commitLocal`, `reconcileRemote`), `CapturePipeline` (OS audio behind raw `PcmInputPort`), `PlaybackEngine` (keyed by `lectureId`), and `CredentialVault` (partial-merge secrets, redacted flags only — Android `DataStore-Tink` vault & redacted `HydrateState` already shipped in PR #23).
   - **Lean Capabilities:** Remove `nativePlayback` and `backgroundCapture` flags from UI; expose data-driven `captureSources: readonly CaptureSourceOption[]` on `CaptureFacet`.
2. **Close the Orphaned `MEET_CAPTION_LINE` Seam (Phase 1B):** Subscribe to exact-origin-validated `MEET_CAPTION_LINE` messages inside the Browser/Extension `CapturePipeline` adapter (pinning a deterministic `"key"` in `chrome-extension/manifest.json` + env override `VITE_MEET_EXTENSION_ORIGIN` for production CWS ID). Captions stream into `TelemetryFrame(kind='caption')` and attach as speaker-attributed context hints to active audio-driven synthesis chunks (they do NOT trigger standalone caption-only synthesis when recording is idle), guarded by an end-to-end relay test.
3. **Reject `lecture_master.ogg.idx`:** A custom seek-index sidecar fails both the **deletion test** and the **one-adapter = hypothetical seam** rule (serves only Phase 2 iOS cold remote seeks, breaks on crash-truncated recordings, and adds R2 dual-object drift). All 5 surfaces keep pure RFC 7845 `.ogg` with standard bitrate-interpolated HTTP `Range` Ogg granule bisection.

## Consequences

- **Positive:** Retires `web-canvas/src/bridge-client/nativeBridge.ts`, `web-canvas/src/bridge-client/anchorStorage.ts`, the monolithic switchboard in `android-app/app/src/main/kotlin/com/voicenote/app/bridge/WebBridge.kt`, `ExportResult` toast hijacking, and 4-dev collisions on one monolithic `web-canvas/src/bridge-client/types.ts`; cuts per-platform adapter boilerplate across 5 OS hosts significantly; isolates high-frequency telemetry from cold React renders.
- **Negative / Mitigation:** Phase 1A.3 delivered the canonical schemas and golden vectors and PR #23 delivered Android `DataStore-Tink` + redacted `HydrateState`, while the 4-frame `HostLink` transport cutover and `MEET_CAPTION_LINE` listener still require a coordinated Phase 1B lockstep PR updating Android `WebViewCompat.addWebMessageListener` and `web-canvas/` `AndroidHostLink` together. Mitigated by running golden JSON round-trip contract tests on both Kotlin and TypeScript in CI.
