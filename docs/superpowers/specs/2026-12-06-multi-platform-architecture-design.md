# VoiceNote Multi-Platform Architecture & Phase 1A/1B/2 Design Specification

**Date:** 2026-12-06  
**Status:** Implemented (Phase 1A, Phase 1B & Phase 2 Complete)  
**Scope:** Complete cross-platform architecture and tech stack across 5 surfaces (**Windows Desktop Rust**, **Website PWA + Chrome Extension**, **Android Kotlin**, **macOS Desktop Rust**, **iOS Swift 6**), shared cloud/audio/SQLite/seam backbone, and concrete vertical-slice execution specifications for **Phase 1A (`1A.1`–`1A.4`)** on the existing repository.

---

## 1. Intent & Why

VoiceNote is expanding from an Android + local dev-mode web prototype into a cohesive, offline-first, multi-device note-taking product maintained by a **4-developer AI-assisted (vibe-coding) team**. Phase 1 prioritizes **Windows (Rust Desktop App)**, **Website (Production PWA + Chrome Extension)**, and **Android (Play-Store-hardened Kotlin App)**; Phase 2 brings **macOS** and **iOS** online without architectural rework.

Forensic audits of `e:/Projects/VoiceNote` and live 2026 platform requirements exposed five urgent architectural fault lines that block scaling if left unfixed:
1. **Play Store & Security Blockers on Android:** `targetSdk = 35` (Play Store requires API 36 since Aug 31, 2026), `onnxruntime-android:1.20.0` + JVM `onnxruntime:1.20.0` (4 KB ELF, fails 16 KB Play validation), Play-banned `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` in both `AndroidManifest.xml:10` and `PermissionHelper.kt:101`, blanket 4-hour `PARTIAL_WAKE_LOCK` + pause `Thread.sleep(10L)` violating Android Vitals, deprecated `security-crypto` with a silent plaintext `SharedPreferences` fallback (`EncryptedPrefsSettingsStorage.kt:26`), hardcoded `D:/Caches/refs/opus`, and an origin-unpinned `@JavascriptInterface` (`__voiceNoteNative`) + `Uri.EMPTY` WebView bridge leaking raw `apiKey` / `cfAccessClientSecret` in `HydrateState`.
2. **Shallow, Split-Brain Host Seam (`TransportPort` / `NativeBridge` / `WebBridge.kt`):** 31 JSON wire envelopes (`types.ts`, 652 LOC) + 12 optional side-channel methods bolted onto `TransportPort` (`transport.ts:47-58`) + 38 forwarding methods on `NativeBridge` (630 LOC) + an 887-line `WebBridge.kt` switchboard. Promoting all 12 methods into a flat `BridgeProtocol v2` would balloon the interface to 43+ shallow envelopes, fragment locality, and worsen 4-dev merge conflicts.
3. **Line-Ceiling-Shattered Web Pipeline & Broken Production Web Storage:** Artificial line ceilings in `liveStreamCoverage.test.ts:479-495` actively force shallow splits, reverse `living-editor/` imports, and grab-bag files (`pcMediaAndExport.ts`). Meanwhile `pcStorage.ts` stores the entire notebook and plaintext secrets in 5 MB `localStorage` with `'m000001'` sort keys incompatible with Android's base-62 `FractionalIndex`, `pcMediaAndExport.ts:447` decodes entire 90-minute recordings into ~1 GB RAM via `decodeAudioData()`, `pcAudioEngine.ts` uploads 256 kbps WAV (11.6x bloat vs Android's 22 kbps Ogg/Opus), `vite.config.ts` exposes a dev `/__ai_proxy` SSRF surface, and `chrome-extension/sidepanel.js:142-156` posts `MEET_CAPTION_LINE` with zero subscribers in `web-canvas`.
4. **3-to-4x Domain Logic Duplication & Offline Sync Collision:** Real on-disk measurements show `AntiFlickerGatekeeper.kt` (806 LOC) + `JsonRepairParser.kt` (585 LOC) + `PatchApplier.kt` (363 LOC) + `FractionalIndex.kt` (95 LOC) = **1,849 LOC**. Duplicating 1,391 LOC of LaTeX/Big-O/Vietnamese-polarity heuristics across 4 languages destroys locality. Worse, `PatchApplier.kt:321-333` calls local `FractionalIndex.rebalance()`, which rewrites every block's `sortKey` and collides catastrophically under offline multi-device sync.
5. **WebKit & Apple Traps Already Present in `web-canvas`:** `editor.css:15` sets mobile base font to `0.96875rem` (15.5px < 16px, triggering iOS auto-zoom), `tokens.css:118` / `WorkspaceShell.tsx:356,738` / `Popover.tsx:101` use bare `100dvh`/`65dvh` (breaking with iOS software keyboard), `scrollAnchor.ts:38` lacks a non-`scrollend` fallback for Safari < 26.2, `LivingEditor.tsx` does not defer incoming AI patches during active WebKit Telex composition, and `uxAudit.test.ts:10-56` duplicates a stale 43-rule subset of `tests/e2e/fixtures/lexicon/ux-rules.ts`.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **One Shared UI (`web-canvas`):** Keep React 19 + TipTap 3 + Vite 8 + Tailwind 4 as the sole document workspace across all 5 surfaces via 3 build modes (`android`, `desktop`, `web`).
- **Two Crisp Seams (Hybrid C+B — see `docs/adr/ADR-002-hybrid-cb-host-seam-and-meet-captions.md`):**
  - External UI seam: `HostRuntime` (`read`, `observe`, `submit`, `attachEditor`) backed by pure in-process `ProjectionCore` (~300 LOC, zero I/O) + 4 narrow view facets (`DocumentFacet`, `CaptureFacet`, `PlaybackFacet`, `VaultFacet`).
  - Process wire seam: 4-frame `HostLink` (`IntentRequest` with `intentId` = `client_op_id`, `IntentReply`, `StatePatch`, `TelemetryFrame`) backed by domain-split schemas in `contracts/seam/{notebook,capture,playback,vault}.schema.json` + golden JSON round-trip vectors, routing into 4 deep host modules (`StorageSyncEngine`, `CapturePipeline` behind `PcmInputPort`, `PlaybackEngine` keyed by `lectureId`, `CredentialVault`).
- **Shared Desktop Rust Core (Win + Mac):** Build one `desktop-app/` Tauri v2 + `desktop-core` Rust workspace (~85–90% reuse between Phase 1 Windows and Phase 2 macOS), varying only the `PcmInputPort` adapter.
- **Native Mobile Thin Shells:** Preserve Android's existing Zero-Compose Kotlin + JNI Opus architecture (`10,299 LOC` main, `8,695 LOC` tests) without forcing Rust `UniFFI`; build Phase 2 iOS as a Native Swift 6 / SwiftUI Thin Shell (`WKWebView` + `LoopbackAssetAdapter` + `GRDBCustomSQLite` + App Store Guideline 4.2 & 4.8 native capabilities).
- **Unified Audio, Local SQLite FTS5 & Cloud Backbone:** Standardize on RFC 7845 Ogg/Opus (`xiph/opus v1.5.2`, 16 kHz mono VOIP, 22 kbps VBR, 20 ms, DTX=0, 1s `fsync`, 80 ms seek pre-roll), Bundled SQLite >= 3.45 everywhere (`unicode61 remove_diacritics 2 tokenchars '_:#+-'` + Vietnamese `đ/Đ -> d/D` triggers), and Supabase (Postgres + Auth Google/Apple + RLS) + Cloudflare R2 (\$0 egress) + Cloudflare Workers Paid (`NoteSynthesisModule`) + Server-Authoritative Append-Only Op-Log Sync.
- **Phase 1A Vertical PR Slices (`<= 25` files/PR):** Ship Play Store/Security/Vault/Hybrid-C+B/Deepening/WebKit readiness in 4 atomic PR slices (`1A.1`–`1A.4`) merged cleanly to `develop` before Phase 1B starts.

### Non-Goals (For Phase 1A)
- Scaffolding `desktop-app/` (Windows Rust Tauri v2), provisioning Supabase/R2/Cloudflare Worker production infrastructure, or shipping iOS/macOS apps (those belong to Phase 1B and Phase 2, governed by this spec).
- Introducing Jetpack Compose on Android, npm dependencies in `chrome-extension/`, or custom sidecar audio index formats (`lecture_master.ogg.idx` is explicitly rejected).
- Adopting AGP 9.x / Gradle 9.x (Dependabot PRs `#7`/`#8` are deferred until Phase 2 to keep Phase 1A stable on AGP `8.13.2` / Gradle `8.14`).

### Anti-Goals
- **Zero raw secrets in WebView DOM, `HydrateState`/`VaultProjection`, client binaries, or Web `localStorage`.**
- **Zero local offline full-lecture `FractionalIndex.rebalance()`** once cloud sync is enabled (only authoritative Supabase Postgres may rebalance lecture sort keys).
- **Zero self-updater code inside Microsoft Store MSIX builds** (violates Store Policy `10.2.2`–`10.2.10`) and **zero Mac App Store Sandbox builds for macOS v1** (breaks `AudioHardwareCreateProcessTap`).
- **Zero weakening of `AGENTS.md` UX invariants** (zero emojis, zero native `<select>`/`checkbox`/`range`, zero `window.alert/confirm/prompt`, zero banned internal jargon, full `prefers-reduced-motion` compliance).
- **Zero direct commits or force pushes to `main` or `develop`.**

---

## 3. Global Constraints

1. **Team & PR Budget:** 4 concurrent vibe-coding developers; target `<= 25` changed files per PR; root `AGENTS.md <= 220` lines / `<= 14 KB`; hot-file edits (`WorkspaceShell.tsx`, `types.ts`, `tokens.css`, `editor.css`, `android-app/core-model/`, `tests/e2e/fixtures/lexicon/ux-rules.ts`) kept minimal and sequenced.
2. **Android Build & Memory Caps:** JDK 21 (Temurin), Gradle `8.14`, AGP `8.13.2`, Kotlin `2.2.21`+, `compileSdk = 36`, `targetSdk = 36`, `buildToolsVersion = "36.0.0"` across all 5 modules, `minSdk = 29`, NDK `27.0.12077973`, CMake `3.22.1`, zero Jetpack Compose, preserve `-Xmx1536m` Gradle / `-Xmx768m` Kotlin daemon caps, 16 KB ELF alignment verified via CI `readelf`.
3. **Rust Toolchain Floor (Phase 1B+):** Rust `1.92+` / edition `2024` (required by `ort = "=2.0.0-rc.15"`), `tauri = "2.13"`, `wry = "0.58"`, `tao = "0.38"`, `rusqlite = "0.43"` (`bundled`), `wasapi = "0.28"`, `windows = "0.101"`, `reqwest = "0.13"`, `symphonia = "0.6"` + `symphonia-opus` (or `symphonia-adapter-libopus`), `opus-codec` (vendoring `xiph/opus v1.5.2`; NEVER `audiopus` due to `RUSTSEC-2026-0150`).
4. **Canonical Audio & SQLite Standards:** RFC 7845 Ogg/Opus (`16 kHz mono`, `OPUS_APPLICATION_VOIP`, `OPUS_SIGNAL_VOICE`, `22 kbps VBR`, `20 ms`, `DTX=0`, `80 ms` seek pre-roll); Bundled SQLite >= `3.45` with `unicode61 remove_diacritics 2 tokenchars '_:#+-'` + Vietnamese `đ/Đ -> d/D` triggers on all 5 surfaces.
5. **Single Inset Seam Per Mobile OS:** Android `MainActivity` consumes `systemBars() or displayCutout() or ime()` returning `WindowInsetsCompat.CONSUMED` (WebView sees `0px` `env(safe-area-inset-*)`); iOS sets `WKWebView.scrollView.contentInsetAdjustmentBehavior = .never` + `bounces = false` so CSS `env(safe-area-inset-*)` + `--vn-viewport-height` owns insets exclusively.
6. **Non-US Windows Signing & Store Compliance:** Microsoft Store MSIX (`runFullTrust`, \$0 registration via `storedeveloper.microsoft.com`, \$0 Microsoft signing, `direct-updater` Cargo feature **disabled**) + Direct NSIS `.exe` / Winget signed via Certum SimplySign Cloud OV (~\$249/yr, `direct-updater` **enabled**).
7. **CI Cost Control:** Every PR runs fast `< 3 min` `ubuntu-latest` gates (`--harness`, `--contracts` hard-fail parity, path-filtered web/extension/Android/Rust clippy). `windows-latest` (2x) and `macos-15` (10x) run ONLY on path-filtered desktop/Apple/contract PRs, nightlies, and `release/*` tags.

---

## 4. Approaches Considered & Decisions

### 4.1 Code-Sharing & Platform Topology
- **Approach 1 (Chosen — Hybrid Model C+):** Shared `web-canvas` UI + Shared `desktop-app/` Rust/Tauri v2 core (Win + Mac) + Native Kotlin Android + Native Swift 6 iOS + Static Web PWA + Shared Contracts & Cloud Backbone. *Why:* Preserves Android's verified 10.3k LOC Kotlin/JNI modules, unlocks 85–90% Win/Mac Rust reuse, satisfies iOS App Store 4.2/4.8 natively, and keeps every surface idiomatic for AI-assisted development.
- **Approach 2 (Rejected — Monolithic Rust `UniFFI` + WASM Everywhere):** Forces `cargo-ndk` + JNA + 4-ABI cross-compile into Android's `-Xmx1536m` Gradle build, collides with `GRDBCustomSQLite` / App Group extensions on iOS, and adds WASM/Tokio friction on Web.
- **Approach 3 (Rejected — Pure Rust GUI on Desktop / Native SwiftUI & Compose Editors / Tauri Mobile / KMP):** Rewriting TipTap + KaTeX + Shiki + Vietnamese Telex IME + FLIP diff animations across platforms destroys 4-dev velocity; Tauri Mobile fights iOS multi-target extensions (`ActivityKit`, `ControlWidget`, Share Extension); KMP leaves Windows Rust and Web unshared.

### 4.2 Cross-Platform Host Seam Architecture
- **Approach 1 (Chosen — Hybrid C+B Seam; `docs/adr/ADR-002-hybrid-cb-host-seam-and-meet-captions.md`):** `HostRuntime` (`read`, `observe`, `submit`, `attachEditor`) + pure in-process `ProjectionCore` + 4 narrow UI facets (`Document`, `Capture`, `Playback`, `Vault`) over a **4-frame `HostLink`** (`IntentRequest`, `IntentReply`, `StatePatch`, `TelemetryFrame`) routing into 4 deep backend modules (`StorageSyncEngine`, `CapturePipeline`, `PlaybackEngine`, `CredentialVault`).
- **Approach 2 (Rejected — Expanded Flat `BridgeProtocol v2` with 43+ Envelopes):** Creates a wide, shallow pass-through interface across 4 host switchboards, mixes hot 60 Hz telemetry with cold snapshots, leaves `user_locked` duplicated 3x, and forces 4 native clones of OS-invariant Q&A/Polish workflows.
- **Approach 3 (Rejected — Bespoke Tauri Commands + Platform-Specific Bridges):** Forks `web-canvas` into platform-specific codepaths and breaks deterministic in-memory E2E testing.

### 4.3 Cloud Backend, Sync & AI Synthesis Locality
- **Approach 1 (Chosen — Supabase Postgres/Auth/RLS + Cloudflare R2 + Cloudflare Workers Paid `NoteSynthesisModule` + Server-Authoritative Append-Only Op-Log Sync; `docs/adr/ADR-003-hosted-note-synthesis-and-server-rebalance.md`):** Postgres enforces RLS and single-source `user_locked` CAS + server-only `FractionalIndex.rebalance()`; R2 gives \$0 audio egress; Workers Paid (30s CPU) runs one deep `NoteSynthesisModule` and routes `audio/ogg` directly to Gemini / OpenAI `/v1/audio/transcriptions` (transcoding to WAV only for OpenAI Chat Completions `input_audio`).
- **Approach 2 (Rejected — PowerSync):** Alpha Rust/Tauri SDK blocks Phase 1 Windows, \$49 -> \$599/mo pricing cliff, Room view workarounds collide with Vietnamese FTS5 triggers, and custom server upload handlers are still needed for `user_locked` CAS.
- **Approach 3 (Rejected — All-Cloudflare D1 + External Auth):** Lacks Postgres RLS (high tenant-leak risk for 4 vibe coders) and weaker concurrent write semantics.

### 4.4 Execution Sequencing (User-Approved Approach A)
- **Step 1 (Docs PR -> `develop`):** Land this Design Spec, `docs/adr/ADR-001..003`, `GLOSSARY.md`, and `docs/architecture/repo-map.md` update first so all 4 teammates synchronize immediately.
- **Step 2 (Phase 1A Vertical PRs `1A.1` -> `1A.4` -> `develop`):** Harden Android Play/Security/Vault, deepen `live-browser/`, land `contracts/` + Hybrid C+B 4-frame `HostLink` + `MEET_CAPTION_LINE`, and lock 8 WebKit guardrails + Web base-62 `sortKey` migration — each PR `<= 25` files and verified via `node scripts/verify.mjs`.
- **Step 3 (Phase 1B & Phase 2 — Separate Subsequent Plans):** Build `desktop-app/` (Windows Rust), Cloud Backbone, Web PWA (`wa-sqlite` FTS5 + WASM `libopus`), Android 1B Parity, then Phase 2 macOS & iOS against the frozen seams from Phase 1A.

---

## 5. Decided Cross-Platform Architecture & Tech Stack

### 5.1 Hybrid C+B Seam Contract

```mermaid
flowchart LR
    subgraph WebUI["web-canvas (Shared UI)"]
        ED["LivingEditor (attachEditor)"]
        BAR["AudioPlayerBar"]
        SET["SettingsDialog"]
        FAC["Narrow Facets: Document | Capture | Playback | Vault"]
        PC["ProjectionCore (~300 LOC pure in-process: user_locked, Telex deferral, intentId)"]
        ED & BAR & SET --> FAC --> PC
    end

    HL["4-Frame HostLink Wire Seam: IntentRequest | IntentReply | StatePatch | TelemetryFrame"]
    PC --> HL

    subgraph Host["Each Native / Worker Host (4 Deep Modules)"]
        SS["StorageSyncEngine (query, commitLocal, reconcileRemote)"]
        CP["CapturePipeline (AEC3, VAD, Ogg/Opus) <- PcmInputPort"]
        PB["PlaybackEngine (keyed by lectureId, 80ms pre-roll, pitch-safe speed)"]
        CV["CredentialVault (partial-merge BYOK, redacted flags only)"]
    end

    HL --> SS & CP & PB & CV
```

- **4 Canonical Wire Frames (`contracts/seam/`):**
  1. `IntentRequest`: `{ frame: 'intent_req', intentId, domain: 'notebook'|'capture'|'playback'|'vault', op, payload }` (`intentId` reused directly as `client_op_id` for Op-Log Sync).
  2. `IntentReply`: `{ frame: 'intent_res', intentId, ok, data?, error?: { code, userMessage } }`.
  3. `StatePatch`: `{ frame: 'state_patch', kind: 'reset'|'delta', generation, domain, revision?, patch }` (cold durable changes only).
  4. `TelemetryFrame`: `{ frame: 'telemetry', kind: 'capture'|'playback'|'caption', payload }` (lossy, coalesced 15–30 Hz on iOS / 15–60 Hz on Desktop/Android/Web; never triggers cold `WorkspaceShell` re-renders).
- **Domain Ownership & Canonical Enums *(settled during Builder Check — Coordinator's Call)*:**
  - **Assistant & Refinement Workflows (`notebook` domain):** Q&A (`ask`, `undoQa`, `clearQa`) and Polish/Rebuild (`polish`, `rebuild`) are first-class `notebook.runAssistant` intents inside `contracts/seam/notebook.schema.json` (with `qaTurns` and `refinement` status in `DocumentProjection`), keeping `web-canvas` 100% pure projection with zero secrets in WebView. Hosts advertise `assistantAvailable`: Android returns `UNSUPPORTED_CAPABILITY` in Phase 1A and routes to the Hosted Cloudflare Worker `NoteSynthesisModule` in Phase 1B (never cloning 1,089-LOC Q&A heuristics natively); `BrowserLiveHostLink` executes them via the deepened TS synthesis module in local/BYOK mode.
  - **`StudioPreferences` (`vault` domain):** All 8 `StudioPreferences` (`summaryStyle`, `customSummaryPrompt`, `finalReviewDepth`, `capturePace`, `micSensitivity`, `noiseSuppression`, `autoRecordMeetings`, `saveLocalAudioBackup`) are host-owned non-secret preferences persisted in `VaultProjection` (`vault.updatePreferences(patch)`), so background Android services, Desktop tray capture, and Phase 2 iOS `AudioRecordingIntent` read capture/summary settings even when WebView is unmounted (deleting hidden `localStorage` reads in `pcPromptRecipes.ts`).
  - **Canonical Lifecycle Enums:** Persisted `LectureStatus` stays **`RECORDING | PAUSED | COMPLETED`** (100% compatible with existing Room rows and `types.ts`, zero breaking 1A DB migration); transient capture lifecycle `CaptureState` is **`IDLE | RECORDING | PAUSED | FINALIZING`**.
- **Lean Capability Surface:** Never expose `nativePlayback` or `backgroundCapture` to UI. Expose data-driven `captureSources: readonly CaptureSourceOption[]` on `CaptureFacet` (picker renders iff `length > 1`) and read remaining flags (`cloudSync`, `byokMode`, `assistantAvailable`) inside leaf modules via a `HostCapabilities` hook rather than prop-drilling through `WorkspaceShell.tsx`.
- **Partial-Secret & Split Vault Semantics (Mandatory in Phase 1A.2) *(settled during Builder Check — Coordinator's Call)*:** Store non-secret settings (`theme`, `baseUrl`, `liveModel`, `consolidatorModel`, `cfAccessClientId`, `StudioPreferences`) in a **separate plain DataStore/table** from Tink/Keychain-encrypted secrets (`apiKey`, `cfAccessClientSecret`) so Keystore reset never wipes user theme/endpoint preferences or breaks cold-start theme sync. `VaultProjection` emits ONLY `{ hasApiKey: boolean, hasCfAccess: boolean, vaultStatus: 'ok' | 'corrupted' }` plus non-secret settings; `vault.updateEndpoint(config, writeOnlySecrets?)` and `vault.testEndpoint(overrides?)` treat `undefined` as "preserve vaulted secret", explicit `null` as "clear secret", and non-empty string as "overwrite" (overwriting or invoking `vault.reset` recovers from `vaultStatus: 'corrupted'`).
- **Phase 1A Web BYOK, Default Credentials & `/__ai_proxy` Policy *(User-Approved)*:**
  - **Web BYOK Secrets:** Move Web BYOK `apiKey` and `cfAccessClientSecret` out of `localStorage` into **`sessionStorage`/memory** in Slice `1A.2`/`1A.3c` (cleared when the browser closes; zero `localStorage` secret persistence even before Phase 1B's Cloudflare Worker ships).
  - **Default Credentials (`sk-test` / `127.0.0.1:8045`):** Empty `DEFAULT_API_KEY` and `DEFAULT_BASE_URL` in **release builds** across Android (`SettingsAndAiModels.kt`) and Web (`pcStorage.ts`), keeping dev/mock defaults strictly scoped to `BuildConfig.DEBUG` / test fixtures so release apps never ship hardcoded loopback cleartext defaults.
  - **`/__ai_proxy` SSRF Restriction (`vite.config.ts`):** Restrict `/__ai_proxy` strictly to local dev (`configureServer`) and require an explicit local-only opt-in env flag (`E2E_ALLOW_LOCAL_AI_PROXY=1`, bound to loopback) when Playwright runs `E2E_WEB_MODE=preview`, removing unconditional open-relay mounting from `configurePreviewServer`.

### 5.2 Complete 5-Surface Tech Stack Matrix

| Surface | Shell & Bridge Adapter | Audio Capture & Playback | Storage, Search & Vault | Packaging, Signing & Ops |
| :--- | :--- | :--- | :--- | :--- |
| **Windows (Phase 1B)** | Tauri v2 (`2.13`, WebView2) + `TauriHostLink` (`invoke("host_intent")` + `tauri::ipc::Channel`) | `wasapi 0.28` + `windows 0.101` (Per-Process App Loopback) + `sonora-aec3` + `rubato` + `ort = "=2.0.0-rc.15"` (Silero VAD v5) + `opus-codec` (`xiph/opus v1.5.2`); Playback: `symphonia 0.6.1` + `symphonia-opus` + `signalsmith-stretch`/`timestretch` -> `cpal` | `rusqlite 0.43` (`bundled`, WAL, FTS5 `remove_diacritics 2` + `đ/Đ -> d/D`) + `keyring` (Win Credential Manager / DPAPI) + `reqwest 0.13.5` + `tokio` | Primary: **Microsoft Store MSIX** (`runFullTrust`, \$0 reg/sign, `direct-updater` **OFF**). Secondary: **NSIS `.exe` + Winget** (Certum SimplySign Cloud OV ~\$249/yr, `direct-updater` **ON**). |
| **Website PWA + Ext (Phase 1B)** | `web-canvas` SPA/PWA on Cloudflare Pages + `WorkerHostLink` (`MessagePort`); Zero-dep Chrome Ext MV3 (`tabCapture` w/ 3s timeout + `offscreen` + wired `MEET_CAPTION_LINE`) | Lean `AudioWorklet` -> Dedicated Worker **single WASM `libopus v1.5.2`** (~150 KB gz) + pure-TS Ogg muxer -> OPFS append chunks (IndexedDB chunk fallback in Private Mode); `<audio>` over OPFS/R2 URL (`ogg-opus-decoder` WASM only for Safari < 18.4) | Custom/vetted FTS5-compiled **`wa-sqlite`**: `OPFSCoopSyncVFS` primary (`visibilitychange`/`pagehide` release + 2s fallback) -> chunked **`IDBBatchAtomicVFS`** (`<= 50` rows/tx, `LIMIT 40` FTS5) for Safari Private/stalled lock; sync-backed cache (prompt "Add to Home Screen" on iOS Safari) | Cloudflare Pages + **Cloudflare Workers Paid (\$5/mo, 30s CPU)** hosting `NoteSynthesisModule` + AI Gateway + HttpOnly/JWT auth via Supabase. |
| **Android (Phase 1A -> 1B)** | Zero-Compose Thin Kotlin View Shell + 120Hz `WebView` + `AndroidHostLink` (`WebViewCompat.addWebMessageListener` pinned to `appassets.androidplatform.net` + debug `127.0.0.1:5173`) | `AudioRecord` + JNI `xiph/opus v1.5.2` (vendored) + `onnxruntime-android:1.24.x` (16 KB ELF) + `LectureCaptureService` (`microphone` FGS, rely on exempt `AudioFlinger`, zero 4h `PARTIAL_WAKE_LOCK`) + `WorkManager 2.11.2`; Phase 1B: `media3-session:1.11.1` `MediaSessionService` + opt-in BLE/SCO (`TYPE_BLE_HEADSET`) | `room-*:2.8.5` + `sqlite-bundled:2.6.2` (`exportSchema = true`) + **`datastore:1.3.0` + `datastore-tink:1.3.0`** + `tink-android:1.24.0` (fail-closed) + `OkHttp 5.3.2` + `okhttp-sse:5.3.2` | `targetSdk = 36`, `buildToolsVersion = "36.0.0"` (5 modules), R8 full mode, Play App Signing (AAB), CI `readelf` 16 KB gate, `ApplicationExitInfo` OEM guidance. |
| **macOS (Phase 2)** | Same `desktop-app/` Tauri v2 + `desktop-core` Rust + `TauriHostLink` (85–90% reuse w/ Windows) | `PcmInputPort` via ~150-LOC Swift static lib (`AudioTapBridge.swift`, `public @_cdecl`) for `AudioHardwareCreateProcessTap` + silent-frame TCC watchdog; shares Rust AEC3/VAD/Opus/`symphonia-opus` playback | Shared `rusqlite 0.43` (`bundled`) + macOS Keychain (`keyring`) + `TrayIconBuilder` | **Direct Developer ID Notarized Universal2 `.dmg` + Homebrew Cask**, Cargo feature `direct-updater` **ON** (shared Ed25519 manifest w/ Win NSIS). |
| **iOS (Phase 2)** | Native Swift 6 / SwiftUI Thin Shell + `WKWebView` + `LoopbackAssetAdapter` (`Network.framework` `NWListener` `127.0.0.1:<port>/<token>/` for `isSecureContext === true`) + `WebKitHostLink` (`WKScriptMessageHandlerWithReply` + `callAsyncJavaScript` 15–30 Hz) | `AVAudioSession` + `AVAudioEngine` + CoreML Silero VAD (Neural Engine) + `libopus v1.5.2` XCFramework; Playback: `AVAudioEngine` + `AVAudioUnitTimePitch` + `MPNowPlayingInfoCenter` (local <25 ms; remote R2 via bitrate-interpolated HTTP `Range` Ogg bisection ~200–420 ms, 80 ms pre-roll) | **`GRDB.swift v7` + `GRDBCustomSQLite`** (App Group `group.com.voicenote.shared` WAL) + iOS Keychain + background `URLSession` | App Store Guideline 4.2 & 4.8: `ActivityKit` Live Activities/Dynamic Island, iOS 18 `ControlWidget` + `AudioRecordingIntent` (synchronous `Activity.request` in `perform()`), Share Extension, `CoreSpotlight`, Haptics, Sign in with Apple. |

---

## 6. Phase 1A Vertical PR Execution Specification (Immediate Implementation Scope)

Every Phase 1A slice MUST stay `<= 25` files, branch from latest `origin/develop`, pass `node scripts/verify.mjs` (plus `--android` when touching `android-app/`), and squash-merge into `develop`:

### Slice 1A.1 — Android Play Store Compliance, Vitals, Single Inset Seam & Candidate 4 Deepening
- **Play & Build:** Bump `targetSdk = 36` and `buildToolsVersion = "36.0.0"` across all 5 Android Gradle modules (`app`, `audio-capture`, `notebook-store`, `ai-pipeline`, `audio-playback`); move hardcoded JVM `onnxruntime:1.20.0` (`android-app/audio-capture/build.gradle.kts:67`) into `libs.versions.toml` and bump both `onnxruntime-android` and JVM `onnxruntime` to `1.24.x` (16 KB ELF aligned); add CI `readelf` 16 KB ELF alignment verification; remove hardcoded `D:/Caches/refs/opus` from `audio-capture/build.gradle.kts:21` and `audio-capture/src/main/cpp/CMakeLists.txt:4` via reproducible vendored/fetched `xiph/opus v1.5.2`; add `release` buildType (`isMinifyEnabled = true`, `isShrinkResources = true`, `proguard-rules.pro`, env-driven signing config); align `kotlinx.coroutines` to `1.10.2` across all 3 coordinates.
- **Vitals & OEM Resilience *(OEM guidance seam settled during Builder Check — Coordinator's Call)*:** Remove `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` from BOTH `AndroidManifest.xml:10` AND `PermissionHelper.kt:101` (keep `Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS`); remove the blanket 4-hour manual `PARTIAL_WAKE_LOCK` in `LectureCaptureService.kt:144-184` (rely on exempt `AudioFlinger` lock during active recording); replace `Thread.sleep(10L)` busy-wait in `SileroOpusAudioEngine.kt:125` with a blocking wait; change `OutboxDrainWorker.kt:46` from `ExistingWorkPolicy.REPLACE` to `KEEP` + add `FOREGROUND_SERVICE_TYPE_DATA_SYNC` / defensive `onTimeout()`; add cold-start `reconcileInterruptedLectures()` + `ApplicationExitInfo` OEM crash detection surfacing a native Android recovery notification/snackbar opening `Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS` strictly when an abnormal OEM kill interrupted a recording (keeping 1A.1 100% inside `android-app/` without premature wire edits; in `1A.3c`, expose `lastAbnormalTermination` on `CaptureFacet` and gate the upfront battery banner behind actual abnormal termination); enable `NotebookDatabase` `exportSchema = true` + `room-testing`.
- **Single Inset Seam:** Remove deprecated `window.statusBarColor` / `window.navigationBarColor` in `SystemBarsSync.kt:34-35`; adopt `enableEdgeToEdge()`; in `MainActivity.kt:40-51`, apply `WindowInsetsCompat.Type.systemBars() or displayCutout() or ime()` padding on `rootContainer` and return `WindowInsetsCompat.CONSUMED` so Chromium WebView receives `0px` CSS `env(safe-area-inset-*)` with zero double-padding.
- **Candidate 4 Deepening:** Widen `LecturePlayer.playAt` (`android-app/core-model/src/main/kotlin/com/voicenote/core/port/LecturePlayer.kt:8`) to accept `lectureId`, deleting `WebBridge.kt:4,64-67`'s concrete `Media3LecturePlayer` import, unsafe downcast, 13th `playLectureAt` constructor parameter, and dead `lectureIdResolver`; move `FileSettingsStorage` and `InMemorySettingsStorage` (`android-app/notebook-store/src/main/kotlin/com/voicenote/store/settings/SettingsStorage.kt:10-34`) to `src/test`; delete the 4 empty 2-line `*Module.kt` files; consolidate duplicated `InMemoryNotebookRepository` / `FakeSettingsRepository` / `FakeAiCompletionPort` into Gradle `java-test-fixtures` on `:core-model`.

### Slice 1A.2 — Android Split Encrypted Vault, Network Security & BYOK Partial-Secret Merge
- Split Android settings storage in `android-app/notebook-store/` into two DataStores: (a) a plain Preferences/Proto DataStore for non-secret config (`theme`, `baseUrl`, `liveModel`, `consolidatorModel`, `cfAccessClientId`, `StudioPreferences`) and (b) a fail-closed **`androidx.datastore:datastore:1.3.0` + `androidx.datastore:datastore-tink:1.3.0` + `com.google.crypto.tink:tink-android:1.24.0`** Android Keystore AEAD DataStore strictly for secrets (`apiKey`, `cfAccessClientSecret`), migrating once read-only from legacy `EncryptedPrefsSettingsStorage.kt` and **deleting the `.getOrElse` plaintext `SharedPreferences` fallback**. On Keystore decryption error (`AEADBadTagException` / `KeyStoreException`), preserve non-secret settings, report `vaultStatus: 'corrupted'` + `hasApiKey: false`, and allow recovery via `vault.reset` or overwriting credentials.
- Move `usesCleartextTraffic` out of main `AndroidManifest.xml` into a debug-only `network_security_config.xml`; set `MIXED_CONTENT_NEVER_ALLOW` in release WebView; add strict `shouldOverrideUrlLoading` routing external URLs to `androidx.browser:browser` Custom Tabs.
- Implement **partial-secret merge semantics** across `SettingsDialog` / `WebBridge` / `PersistentSettingsRepository` (`undefined` preserves vaulted secret, `null` clears, non-empty overwrites) and redact `HydrateState` (`hasApiKey`, `hasCfAccess`, `vaultStatus` flags only, zero raw secrets in WebView heap) while keeping BYOK `SaveSettings` and `TestConnection` 100% functional.

### Slice 1A.3 (`1A.3a`–`1A.3d`) — Codebase Deepening (Candidates 1–3), `contracts/` & Hybrid C+B 4-Frame `HostLink`
*(Split into 4 sequential PRs during Builder Check to enforce `<= 25` files/PR strictly — Coordinator's Call):*

- **PR 1A.3a — Candidate 1 (`live-browser/` Deepening — ADR-001):** Collapse `web-canvas/src/bridge-client/live-browser/` into 3 deep modules (**Live Note Synthesis**, **Browser Audio & Media**, **Neutral Document/Visual Formatting**), remove `RefinerCallbacks` bags, reverse `living-editor/` imports, and hidden `localStorage` reads in `pcPromptRecipes.ts`, and replace line-ceiling assertions in `liveStreamCoverage.test.ts:479-495` with import-direction & interface-level behavioral tests (updating `AGENTS.md`, `web-canvas/AGENTS.md`, and `repo-map.md` in lockstep).
- **PR 1A.3b — Candidate 3 (Single Data-Driven Lexicon, Schemas & Harness):** Extract canonical `contracts/lexicon/ux-rules.json` consumed by `tests/e2e/fixtures/lexicon/ux-rules.ts`, `web-canvas/src/workspace-views/uxAudit.test.ts` (deleting its stale 43-rule inline copy), and `chrome-extension/extension.test.mjs` (deleting its regex-over-TS parser). Create domain-split `contracts/seam/{notebook,capture,playback,vault}.schema.json` + `contracts/golden-vectors/` executed via real Kotlin `kotlinx.serialization` and TypeScript serializers (retiring `android-runner.ts:331-567`'s comment-splitting regex scraper) + cross-platform `GradleRunner` (POSIX `./gradlew` + Windows `gradlew.bat`). Upgrade `scripts/verify.mjs` wire-contract drift check to hard `[FAIL]` and add `toml` + `xcconfig` version parser support in `scripts/hooks/gitflow-rules.mjs`, `scripts/bump-version.mjs`, and `scripts/verify.mjs`.
- **PR 1A.3c — Candidate 2 Core Cutover (Hybrid C+B Seam, Lockstep Android Transport & `MEET_CAPTION_LINE` — ADR-002):** Implement pure in-process `ProjectionCore` + `HostRuntime` + 4 narrow UI facets + 4-frame `HostLink` adapters (`AndroidHostLink` via lockstep `WebViewCompat.addWebMessageListener` pinned to `https://appassets.androidplatform.net` + `BuildConfig.DEBUG` `http://127.0.0.1:5173`, `BrowserLiveHostLink`, `InMemoryHostLink`), deduplicate `BrowserMockAdapter` and `PcNotebookStore` onto one shared `NotebookStore` parameterized by persistence adapter, split Android's 887-line `WebBridge.kt` into 4 deep backend handlers, expose `lastAbnormalTermination` on `CaptureFacet`, pin a deterministic `"key"` in `chrome-extension/manifest.json` (+ `VITE_MEET_EXTENSION_ORIGIN` override) to wire exact-origin `MEET_CAPTION_LINE` into `CapturePipeline` as speaker-attributed context hints + `TelemetryFrame(kind='caption')` (no standalone caption-only synthesis when idle), and keep a tiny temporary legacy-envelope shim inside `tests/e2e/helpers/bridge-driver.ts` so existing 20 Playwright tier specs remain green.
- **PR 1A.3d — E2E & DOM Test Migration to 4-Frame `HostLink`:** Migrate `tests/e2e/helpers/bridge-driver.ts`, `sample-envelopes.ts`, `contract.spec.ts`, `tests/e2e/tier1..5`, `workspace.dom.test.tsx`, and `nativeBridge.test.ts` directly onto `HostLink`/`InMemoryHostLink` and delete the temporary legacy shim, `NativeBridge`, and `anchorStorage.ts`.

### Slice 1A.4 — 8 WebKit Guardrails, Web Base-62 `sortKey` Migration & Playwright `webkit` CI
- `web-canvas/src/styles/editor.css:15`: raise `.vn-editor-prose` mobile base font from `0.96875rem` (15.5px) to `1rem` (16px) and guarantee all inputs render `>= 16px` on compact viewports.
- Replace bare `100dvh`/`65dvh` in `tokens.css:118`, `WorkspaceShell.tsx:356,738`, and `Popover.tsx:101` with `--vn-viewport-height` synced via `window.visualViewport`.
- Add ~180 ms scroll-idle fallback in `web-canvas/src/living-editor/scroll/scrollAnchor.ts` when `'onscrollend' in window === false`.
- Wire `EditorProjectionSink.isComposingBlock(blockId)` inside `LivingEditor.tsx` (via `HostRuntime.attachEditor`) so incoming AI/sync patches defer cleanly until `compositionend` for Vietnamese Telex/VNI IME; delegate `ExportMarkdown(clipboard)` through the host seam.
- Add deterministic load-time migration (`schemaVersion: 1 -> 2`) in `pcStorage.ts` converting legacy `'m000001'` sort keys to Android's base-62 `FractionalIndex` (`0-9A-Za-z`, `MID_CHAR='V'`) so ASCII `'V' < 'm'` never inverts block ordering.
- Add a Playwright `webkit` smoke/IME/viewport project to `tests/e2e/` and CI.

---

## 7. What Is Left to the Builder

During planning (`superpowers:writing-plans`) and implementation of each Phase 1A slice, the builder decides:
- Exact internal helper decomposition and TypeScript/Kotlin file names inside each newly deepened module (so long as external interfaces, schema files, and behavioral tests match Sections 5–6).
- Exact Gradle `FetchContent` vs checked-in Git submodule mechanics for vendoring `xiph/opus v1.5.2` (provided the build works cleanly on Linux CI, Windows, and macOS without `D:/Caches/refs/opus` and passes SHA-256 verification).
- Whether `ProjectionCore` uses `useSyncExternalStore` selectors per slice or per facet hook inside `web-canvas` (provided hot 15–60 Hz telemetry never re-renders cold `WorkspaceShell` / `LivingEditor` trees).
- Exact migration fallback code if AGP `8.13.2` / Kotlin `2.2.21` encounters metadata friction with `datastore-tink:1.3.0` (fallback allowed: `datastore:1.2.1` + 40-line `TinkAeadSerializer` with identical fail-closed Keystore AEAD and zero plaintext fallback).
- Deferral of Candidates 5, 6 (`LivingDocumentController`), and 7 (`WorkspaceController`) to Phase 1B unless a Phase 1A PR naturally eliminates part of their plumbing.

---

## 8. Implementation Status & AGP 9 / Gradle 9 Compatibility Verdict

### 8.1 Completed Multi-Platform Delivery (Phase 1A, Phase 1B & Phase 2)
All surfaces specified in Sections 5–6 are implemented on `develop` over the frozen 4-frame `HostLink` v2 contract (`contracts/seam/*.schema.json` + `contracts/golden-vectors/host-link-v2.json`), unified 8-file SemVer lockstep (`1.5.0`), and fail-closed CI + `scripts/verify.mjs` gates:
- **Shared Contracts & Harness (`contracts/`, `scripts/`, `.github/workflows/ci.yml`):** Canonical UX lexicon (`contracts/lexicon/ux-rules.json`), domain-split `HostLink` v2 schemas, golden round-trip vectors, 8-file SemVer lockstep (`contracts/manifest.json`, `web-canvas/package.json`, `tests/e2e/package.json`, `chrome-extension/manifest.json`, `android-app/app/build.gradle.kts`, `desktop-app/Cargo.toml`, `apple-app/Config/Version.xcconfig`, `cloud-backbone/package.json`), and path-filtered CI jobs wired into `"CI Gate"`.
- **Web Canvas PWA & Chrome Extension (`web-canvas/`, `chrome-extension/`):** `HostRuntime` + `ProjectionCore` + `AndroidHostLink` / `TauriHostLink` / `WebKitHostLink` / `WorkerHostLink`, OPFS/IDB Ogg/Opus storage, bundled SQLite FTS5 persistence, `CloudSyncClient`, WebKit guardrails, and MV3 Meet caption relay.
- **Android App (`android-app/`):** Play-Store-hardened `targetSdk = 36` Kotlin thin shell, fail-closed Tink DataStore vault, single inset seam, vendored `xiph/opus v1.5.2` JNI, 16 KB ELF alignment, `CloudBackboneClient`, Media3 `MediaSessionService`, and opt-in BLE/SCO capture.
- **Desktop App (`desktop-app/`):** Shared Rust edition 2024 workspace (`desktop-core` + `desktop-shell` with `direct-updater` Store MSIX feature matrix), Windows WASAPI loopback, macOS Swift 6 `AudioTapBridge` (`AudioHardwareCreateProcessTap` + silent-frame TCC watchdog), Tauri v2 shell, and `.dmg`/Homebrew/MSIX/WinGet packaging.
- **Apple iOS App (`apple-app/`):** Swift 6 `KeyleafCore` package (`HostLink` v2 golden parity, `LoopbackAssetAdapter` on `127.0.0.1/<token>/`, `OggRangeBisection`, SQLite FTS5 Vietnamese store, fail-closed `KeychainVault`) + SwiftUI `WKWebView` thin shell (`KeyleafIOS`), `ActivityKit` Live Activities, iOS 18 `ControlWidget`, and `KeyleafShareExtension`.
- **Cloud Backbone (`cloud-backbone/`):** Supabase Postgres RLS + `SECURITY INVOKER` Op-Log CAS & server-only `FractionalIndex` rebalance migrations (`0001`, `0002`), Cloudflare Workers Paid `NoteSynthesisModule`, JWT/SSRF guards, R2 `OggS` Range gateway, and CI + `verify.mjs --cloud` fail-closed wiring.

### 8.2 Android Dependency Modernization & AGP 9 / Gradle 9 Compatibility Verdict
- **Verified Safe Upgrades (kept on AGP `8.13.2` + Gradle `8.14` + Kotlin `2.2.21` + KSP `2.2.21-2.0.5` + Room `2.8.5` + NDK `27.0.12077973`):**
  - `kotlinx-coroutines` `1.10.2 -> 1.11.0`, `kotlinx-serialization-json` `1.9.0 -> 1.11.0`, `okhttp` `5.3.2 -> 5.4.0`, `onnxruntime` (`onnxruntime-android` + JVM `onnxruntime`) `1.24.3 -> 1.32.0`, `androidx.appcompat` `1.7.1 -> 1.8.0`, `androidx.work` `2.11.2 -> 2.12.0`, and `androidx.browser` `1.9.0 -> 1.10.0`.
  - Verified with `:core-model:test`, all 5 Android module `testDebugUnitTest` suites, `:app:assembleDebug`, `:app:lintVitalRelease`, `:app:minifyReleaseWithR8` / `:app:assembleRelease`, and `llvm-readelf` 16 KB (`0x4000`) `PT_LOAD` ELF alignment across all 5 `lib/arm64-v8a/*.so` libraries (`libkeyleaf_opus.so`, `libonnxruntime.so`, `libonnxruntime4j_jni.so`, `libsqliteJni.so`, `libdatastore_shared_counter.so`).
- **AGP 9.x / Gradle 9.x / Kotlin 2.5.0 / OkHttp 5.5.x Verdict — Deferred to a Dedicated Lockstep Toolchain Migration PR:**
  1. **Gradle `9.9.3` (Dependabot PR `#7`) is incompatible with AGP `8.13.2`:** Gradle `9.6.0+` removed the internal `org.gradle.api.problems.internal.InternalProblems` API that AGP `8.13.2`'s `com.android.internal.library` requires (verified in CI run `47606121798`).
  2. **AGP `9.5.3` (Dependabot PR `#8`) requires Gradle `>= 9.6.0` and removes legacy `org.jetbrains.kotlin.android`:** Upgrading AGP to `9.x` fails on Gradle `8.14` (`Minimum supported Gradle version is 9.6.0`, CI run `47618739232`) and requires migrating all 5 Android modules to AGP built-in Kotlin alongside KSP2 (`2.3.x`), Room `2.8.5` KSP2 schema verification, and full R8 release validation.
  3. **`okhttp-android:5.5.1` (Dependabot PR `#24`) requires `compileSdk >= 37`:** Its `aar-metadata.properties` declares `minCompileSdk=37`, which fails `:app:checkDebugAarMetadata` on AGP `8.13.2` (maximum supported `compileSdk = 36`, CI run `47718388061`). `okhttp 5.4.0` is the latest release supporting `compileSdk = 36`.
  4. **`kotlinx-serialization-json:1.12.0` / `1.13.0` (Dependabot PR `#24`) targets Kotlin `2.4.10` metadata:** Kotlin `2.2.21` reads Kotlin metadata up to `2.3.x` (`1.11.0` targets `kotlin-stdlib 2.3.20` and builds cleanly), whereas `1.12.0+` and `kotlin = "2.5.0"` (which emits `org.jetbrains.kotlin.android` deprecation warnings across all 5 modules on AGP `8.13.2`) belong in the coordinated AGP `9.x` + Gradle `9.6+` + `compileSdk = 37` migration PR.
