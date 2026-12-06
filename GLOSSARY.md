# VoiceNote Domain & Architecture Glossary

Shared vocabulary across all 5 surfaces (Windows, Website, Android, macOS, iOS) and all 4 developers. Use these exact terms in code, PR titles, design specs, and architecture reviews.

---

## 1. Architecture Vocabulary (`/codebase-design`)

Do **not** substitute "component", "service", "unit", "API", "signature", "boundary", "layer", or "wrapper" when referring to these concepts:

- **Module:** Anything with an interface and an implementation (function, class, package, or vertical slice).
- **Interface:** Everything a caller must know to use a module correctly — types, invariants, ordering constraints, error modes, configuration, and performance characteristics.
- **Implementation:** The code hidden inside a module behind its interface.
- **Depth:** Leverage at the interface — how much behavior a caller or test exercises per unit of interface it must learn (**deep** = small interface + rich hidden implementation; **shallow** = wide interface + thin pass-through).
- **Seam:** The location where a module's interface lives so behavior can vary without editing callers. **One adapter = hypothetical seam; two adapters = real seam.**
- **Adapter:** A concrete thing sitting at a seam that satisfies an interface (e.g., `AndroidHostLink`, `TauriHostLink`, `InMemoryHostLink`).
- **Leverage:** Capability gained per unit of interface learned across callers and tests.
- **Locality:** Concentration of change, bugs, knowledge, and verification inside one module rather than scattered across callers.

---

## 2. VoiceNote Domain Concepts

- **Notebook:** Top-level workspace holding all **Courses**, **Lectures**, and **NoteBlocks** for a user.
- **Course:** Organizational folder grouping related **Lectures** (e.g., a university subject or recurring meeting series).
- **Lecture (Session):** A single recording and note-taking session with persisted `LectureStatus` (`RECORDING`, `PAUSED`, `COMPLETED`) and transient capture lifecycle `CaptureState` (`IDLE`, `RECORDING`, `PAUSED`, `FINALIZING`), an immutable audio recording (`lecture_master.ogg`), an ordered sequence of **NoteBlocks**, and optional **AssistantTurns**.
- **NoteBlock:** Atomic structured unit inside a **Lecture** (heading, paragraph/table, list, callout, math, code/`svg`/`chart`), ordered by a base-62 **FractionalIndex** `sortKey`, versioned by a monotonic `revision`, and protected by `user_locked` once manually edited by the user.
- **FractionalIndex:** Base-62 lexicographic ordering key (`0-9A-Za-z`, `MID_CHAR='V'`) enabling lock-free insertion between adjacent **NoteBlocks**. Local offline clients never run full-lecture `rebalance()`; only authoritative Postgres emits `RebalanceLectureKeys`.
- **PatchApplier CAS:** Deterministic Compare-And-Swap commit engine applying `SanitizedBlockMutation[]` against SQLite while strictly preserving `user_locked` blocks and monotonic block `revision`s.
- **NoteSynthesisModule:** Deep AI pipeline module (hosted on Cloudflare Workers Paid in hosted mode) turning audio segments and compact active-block context into validated `SanitizedBlockMutation[]` and verbatim transcripts (housing prompt recipes, context compaction, JSON repair, and anti-flicker gating).
- **HostRuntime & ProjectionCore:** The UI-side deep module in `web-canvas` exposing `read`, `observe`, `submit`, and `attachEditor`, hiding optimistic `user_locked` tracking, Vietnamese Telex/VNI composition deferral, `intentId` correlation, and hot/cold state separation.
- **HostLink:** The 4-frame process wire seam (`IntentRequest`, `IntentReply`, `StatePatch`, `TelemetryFrame`) between `ProjectionCore` and any host adapter (`TauriHostLink`, `AndroidHostLink`, `WebKitHostLink`, `WorkerHostLink`, `InMemoryHostLink`).
- **StorageSyncEngine:** Deep host module owning bundled SQLite (>= 3.45, FTS5 `remove_diacritics 2` + Vietnamese `đ/Đ -> d/D` triggers), chunk outbox, and Server-Authoritative Append-Only Op-Log Sync (`SyncOp` push/pull against Supabase Postgres + R2 `.ogg` uploads).
- **CapturePipeline & PcmInputPort:** Deep host audio module converting raw 16 kHz/48 kHz PCM from an OS-specific `PcmInputPort` adapter (WASAPI Process Loopback, macOS `AudioTapBridge`, Android `AudioRecord`, iOS `AVAudioEngine`, Web `AudioWorklet` / Extension `tabCapture`) through AEC3, Silero VAD v5, and `xiph/opus v1.5.2` into crash-safe RFC 7845 Ogg/Opus dual-sink files (`lecture_master.ogg` + `chunk_<seq>.ogg`).
- **PlaybackEngine:** Deep host audio playback module keyed strictly by `lectureId`, providing pitch-preserving variable speed (`0.5x`–`2.0x`), 80 ms Opus seek pre-roll, background/tray/lock-screen controls, and isolated high-frequency `TelemetryFrame` progress emission.
- **CredentialVault:** Deep host secret module backed by OS secure storage (Windows Credential Manager/DPAPI, macOS/iOS Keychain, Android `DataStore-Tink`) enforcing partial-merge BYOK updates and exposing only redacted boolean flags over `HostLink`.
- **Single Inset Seam:** Platform contract ensuring exactly one owner applies safe-area and keyboard insets per mobile OS (Android `MainActivity` consumes insets natively; iOS `WKWebView` delegates insets to CSS `env(safe-area-inset-*)` + `--vn-viewport-height`).
