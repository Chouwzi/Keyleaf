# Keyleaf Domain & Architecture Glossary

Shared vocabulary for all 4 developers across Keyleaf's **4 current repository surfaces** (`web-canvas/`, `android-app/`, `chrome-extension/`, `tests/e2e/`) and **5 target product surfaces** (Windows desktop, Website/PWA, Android, macOS, iOS). Use these exact terms in code, PR titles, design specs, and architecture reviews.

> **Status Tags:** `[Implemented]` = shipped on `develop`; `[Partial]` = partially shipped with remaining Phase 1B/2 scope noted; `[Planned Phase 1B/2]` = designed in ADRs/contracts, runtime implementation pending.

---

## 1. Architecture Vocabulary (`/codebase-design`)

Do **not** substitute "component", "service", "unit", "API", "signature", "boundary", "layer", or "wrapper" when referring to these concepts:

- **Module:** Anything with an interface and an implementation (function, class, package, or vertical slice).
- **Interface:** Everything a caller must know to use a module correctly — types, invariants, ordering constraints, error modes, configuration, and performance characteristics.
- **Implementation:** The code hidden inside a module behind its interface.
- **Depth:** Leverage at the interface — how much behavior a caller or test exercises per unit of interface it must learn (**deep** = small interface + rich hidden implementation; **shallow** = wide interface + thin pass-through).
- **Seam:** The location where a module's interface lives so behavior can vary without editing callers. **One adapter = hypothetical seam; two adapters = real seam.**
- **Adapter:** A concrete thing sitting at a seam that satisfies an interface — shipped adapters (`AndroidHostLink` + 4-handler Android `WebBridge` over `WebViewCompat`, `BrowserLiveHostLink`, `InMemoryHostLink` `[Implemented]`) and unbuilt cross-platform host adapters (`TauriHostLink`, `WebKitHostLink`, `WorkerHostLink` `[Planned Phase 1B/2]`).
- **Leverage:** Capability gained per unit of interface learned across callers and tests.
- **Locality:** Concentration of change, bugs, knowledge, and verification inside one module rather than scattered across callers.

---

## 2. Keyleaf Domain Concepts

- **Notebook `[Implemented]`:** Top-level workspace holding all **Courses**, **Lectures**, and **NoteBlocks** for a user.
- **Course `[Implemented]`:** Organizational folder grouping related **Lectures** (e.g., a university subject or recurring meeting series).
- **Lecture (Session) `[Implemented]`:** A single recording and note-taking session with persisted `LectureStatus` (`RECORDING`, `PAUSED`, `COMPLETED`) and transient capture lifecycle `CaptureState` (`IDLE`, `RECORDING`, `PAUSED`, `FINALIZING`), an immutable audio recording (`lecture_master.ogg`), an ordered sequence of **NoteBlocks**, and optional **AssistantTurns**.
- **NoteBlock `[Implemented]`:** Atomic structured unit inside a **Lecture** (heading, paragraph/table, list, callout, math, code/`svg`/`chart`), ordered by a base-62 **FractionalIndex** `sortKey`, versioned by a monotonic `revision`, and protected by `user_locked` once manually edited by the user.
- **FractionalIndex `[Partial]`:** Base-62 lexicographic ordering key (`0-9A-Za-z`, `MID_CHAR='V'`) enabling lock-free insertion between adjacent **NoteBlocks**. Web `128`-char local headroom shipped in `web-canvas/src/shared/fractionalIndex.ts`; Android `32`-char threshold in `android-app/notebook-store/src/main/kotlin/com/keyleaf/store/logic/FractionalIndex.kt`, local `rebalance()` removal in `android-app/notebook-store/src/main/kotlin/com/keyleaf/store/logic/PatchApplier.kt`, and server-only Postgres `RebalanceLectureKeys` remain Phase 1B.
- **PatchApplier CAS `[Implemented — Android :notebook-store; multi-platform sync alignment in Phase 1B]`:** Deterministic Compare-And-Swap commit engine applying `SanitizedBlockMutation[]` against SQLite while strictly preserving `user_locked` blocks and monotonic block `revision`s.
- **NoteSynthesisModule `[Partial]`:** Deep AI pipeline turning audio segments and compact active-block context into validated `SanitizedBlockMutation[]` and verbatim transcripts (housing prompt recipes, context compaction, JSON repair, and anti-flicker gating). Local Web (`web-canvas/src/bridge-client/live-browser/pcAiPipeline.ts`) and Android (`android-app/ai-pipeline/`) modules are shipped; hosted Cloudflare Workers Paid gateway is planned for Phase 1B.
- **HostRuntime & ProjectionCore `[Implemented]`:** UI-side deep module in `web-canvas/src/bridge-client/{hostRuntime,projectionCore}.ts` (shipped in PR #27 and cut over across `web-canvas/src/workspace-views/` in PR #31 / Phase 1A.3d) exposing `read`, `observe`, `submit`, `attachEditor`, and 4 narrow view facets (`DocumentFacet`, `CaptureFacet`, `PlaybackFacet`, `VaultFacet`), hiding optimistic `user_locked` tracking, Vietnamese Telex/VNI composition deferral, `intentId` correlation, and hot/cold state separation.
- **HostLink `[Implemented]`:** The 4-frame process wire seam (`IntentRequest`, `IntentReply`, `StatePatch`, `TelemetryFrame`) between `ProjectionCore` and host adapters. Canonical JSON schemas (`contracts/seam/`), golden round-trip vectors (`contracts/golden-vectors/host-link-v2.json`), TypeScript core (`web-canvas/src/bridge-client/hostLink.ts`), Kotlin models (`android-app/core-model/src/main/kotlin/com/keyleaf/core/model/HostLinkModels.kt`), **`AndroidHostLink` `[Implemented]`** (`web-canvas/src/bridge-client/androidHostLink.ts` + 4-handler Android `WebBridge` over `WebViewCompat`), and **`BrowserLiveHostLink` / `InMemoryHostLink` `[Implemented]`** (`web-canvas/src/bridge-client/{browserLiveHostLink,inMemoryHostLink}.ts`) are shipped; Desktop/Apple/Hosted Worker adapters (`TauriHostLink`, `WebKitHostLink`, `WorkerHostLink`) remain `[Planned Phase 1B/2]`.
- **StorageSyncEngine `[Partial]`:** Deep host persistence and sync module. Android Room + bundled SQLite FTS5 (`remove_diacritics 2` + Vietnamese `đ/Đ -> d/D` triggers) and local chunk outbox are shipped; Server-Authoritative Append-Only Op-Log Sync (`SyncOp` push/pull against Supabase Postgres + R2 `.ogg` uploads) is planned for Phase 1B.
- **CapturePipeline & PcmInputPort `[Partial]`:** Deep host audio module converting raw 16 kHz/48 kHz PCM into crash-safe RFC 7845 Ogg/Opus dual-sink files (`lecture_master.ogg` + `chunk_<seq>.ogg`) through DSP, Silero VAD, and `xiph/opus v1.5.2`. Android (`android-app/audio-capture/`), Web `AudioWorklet`, and Chrome Extension Google Meet tab capture are shipped; Windows WASAPI, macOS `AudioTapBridge`, and iOS `AVAudioEngine` `PcmInputPort` adapters are planned for Phase 2.
- **PlaybackEngine `[Partial]`:** Deep host audio playback module keyed strictly by `lectureId`, providing pitch-preserving variable speed (`0.5x`–`2.0x`), 80 ms Opus seek pre-roll, and isolated progress telemetry. Android Media3 (`android-app/audio-playback/`) and Web playback are shipped; desktop/Apple hosts are planned for Phase 2.
- **CredentialVault `[Implemented]`:** Deep host secret module backed by OS secure storage enforcing partial-merge BYOK updates and exposing only redacted boolean flags over the host bridge. Android `DataStore-Tink` vault, redacted `HydrateState`, and `HostLink` v2 `VaultHostHandler` (`android-app/app/src/main/kotlin/com/keyleaf/app/bridge/VaultHostHandler.kt`) shipped in PR #23 and PR #27; Desktop/Apple native vaults remain `[Planned Phase 1B/2]`.
- **Single Inset Seam `[Implemented — Android & Web; iOS WKWebView host planned Phase 2]`:** Platform contract ensuring exactly one owner applies safe-area and keyboard insets per mobile OS (Android `android-app/app/src/main/kotlin/com/keyleaf/app/MainActivity.kt` consumes insets natively; Web/iOS `WKWebView` delegates insets to CSS `env(safe-area-inset-*)` + `--vn-viewport-height`).
