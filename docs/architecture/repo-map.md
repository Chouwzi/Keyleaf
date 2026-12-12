# Keyleaf Repository Architecture & Collaboration Map

> **Naming Boundary:** Product, brand, docs, packages, Android `com.keyleaf.*` (`applicationId = "com.keyleaf.app"`), JNI (`libkeyleaf_opus.so`), skills, and CI are **Keyleaf** (`Chouwzi/Keyleaf`).

## 1. System Topology (Multi-Platform Surfaces, Cloud Backbone & Shared Contracts)

```mermaid
flowchart LR
    subgraph Contracts["contracts (Canonical Lexicon, Seam Schemas & Golden Vectors)"]
        C_LEX["lexicon/ux-rules.json + manifest.json"]
        C_SEAM["seam/*.schema.json + golden-vectors/*.json"]
    end

    subgraph Web["web-canvas (Bun + React 19 + TipTap + Vite 8 PWA)"]
        WC_UI["workspace-views / living-editor / ui-primitives / shared"]
        WC_BR["HostRuntime + ProjectionCore + Android/Tauri/WebKit/Worker HostLinks"]
    end

    subgraph Android["android-app (Gradle 8.14 + AGP 8.13.2 + Kotlin 2.2 + JDK 21+)"]
        A_CM[":core-model (JVM wire models)"]
        A_NS[":notebook-store (Room + SQLite FTS5)"]
        A_AC[":audio-capture (NDK 27 + CMake + xiph/opus v1.5.2)"]
        A_AI[":ai-pipeline (OkHttp + Patch Pipeline + CloudBackboneClient)"]
        A_AP[":audio-playback (Media3 MediaSessionService)"]
        A_APP[":app (Thin View Shell + WebView + Tink Vault + ForegroundService)"]
    end

    subgraph Desktop["desktop-app (Rust Edition 2024 + Tauri v2 Win/macOS)"]
        D_CORE["crates/desktop-core (HostLink v2, SQLite FTS5 vi, Ogg/Opus, Vault)"]
        D_SHELL["crates/desktop-shell (WASAPI, macOS Tap FFI, Keychain, Updater)"]
        D_TAP["macos-audio-tap (Swift 6 AudioTapBridge + TCC Watchdog)"]
    end

    subgraph Apple["apple-app (iOS Swift 6 + SwiftUI Thin Shell)"]
        I_CORE["KeyleafCore (HostLink v2, LoopbackAssetAdapter, OggRangeBisection, SQLite FTS5 vi, KeychainVault)"]
        I_SHELL["KeyleafIOS + KeyleafWidgets + KeyleafShareExtension"]
    end

    subgraph Cloud["cloud-backbone (Supabase Postgres RLS + Cloudflare Workers Paid & R2)"]
        CL_SQL["supabase/migrations (RLS + Op-Log CAS + Server Rebalance)"]
        CL_WRK["worker/src (JWT Auth, Op-Log Sync, R2 Range Audio, NoteSynthesisModule)"]
    end

    subgraph Ext["chrome-extension (Manifest V3, Zero Deps)"]
        EXT_BG["background.js + meet-content.js + sidepanel.*"]
    end

    subgraph E2E["tests/e2e (Bun + Playwright 5 Tiers)"]
        E2E_T["contract.spec.ts + tier1..tier5 + fixtures/lexicon/ux-rules.ts"]
    end

    WC_UI --> WC_BR
    WC_BR <-->|"HostLink v2 (AndroidHostLink)"| A_CM
    WC_BR <-->|"HostLink v2 (TauriHostLink)"| D_SHELL
    WC_BR <-->|"HostLink v2 (WebKitHostLink)"| I_SHELL
    Web -->|"vite build -> assets/web/"| A_APP
    A_APP --> A_CM & A_NS & A_AC & A_AI & A_AP
    D_SHELL --> D_CORE
    D_TAP -->|"PcmInputPort C-ABI"| D_SHELL
    I_SHELL --> I_CORE
    Web & Android & Desktop & Apple -.->|"HTTPS JWT Op-Log / R2 / NoteSynthesis"| Cloud
    Ext -->|"Meet captions & localhost:5173 live mode"| Web
    Contracts -.->|"Canonical UX lexicon & HostLink v2 golden parity"| Web & Android & Desktop & Apple & Cloud & Ext & E2E
    E2E -.->|"Bridge parity + Tier 1-5"| Web & Android & Ext
```

---

## 2. Surface Reference Matrix

| Surface | Path | Runtime / Build | Fast Verification Command | Scoped Agent Guide |
| :--- | :--- | :--- | :--- | :--- |
| **Web Canvas (PWA)** | `web-canvas/` | Bun 1.3+, Vite 8, Vitest 5, Playwright, OPFS/SQLite FTS5 | `bun run typecheck && bun run test && bun run build` | `web-canvas/AGENTS.md` |
| **Android App** | `android-app/` | JDK 21+ HotSpot (Temurin 21/23), Gradle 8.14, AGP 8.13.2, NDK 27, CMake 3.22.1, `xiph/opus v1.5.2` | `./gradlew :core-model:test testDebugUnitTest --no-daemon --console=plain` | `android-app/AGENTS.md` |
| **Desktop App (Win + macOS)** | `desktop-app/` | Rust `>= 1.92` edition 2024, Cargo workspace, Tauri v2, Swift 6 (`macos-audio-tap`) | `cargo test --manifest-path desktop-app/Cargo.toml --workspace` | `desktop-app/AGENTS.md` |
| **Apple iOS App** | `apple-app/` | Swift 6 strict concurrency, SwiftUI + `WKWebView`, XcodeGen (`apple-app/project.yml`) | `swift test --package-path apple-app/KeyleafCore` (macOS / `macos-15` CI) | `apple-app/AGENTS.md` |
| **Cloud Backbone** | `cloud-backbone/` | Bun 1.3+ (zero runtime deps), Supabase Postgres RLS SQL, Cloudflare Workers Paid & R2 | `bun test` (in `cloud-backbone/`) / `node scripts/verify.mjs --cloud` | `cloud-backbone/AGENTS.md` |
| **Chrome Extension** | `chrome-extension/` | Node 20+, Manifest V3 (zero npm deps) | `node chrome-extension/extension.test.mjs` | `chrome-extension/AGENTS.md` |
| **E2E Suite** | `tests/e2e/` | Bun 1.3+, Playwright 1.61 | `bun run typecheck` / `bun run test:e2e:contract` | `tests/e2e/AGENTS.md` |
| **Shared Contracts** | `contracts/` | Canonical JSON schemas, lexicon, golden vectors | `node scripts/verify.mjs --contracts` | `AGENTS.md` |
| **Repo Harness** | `scripts/`, `.agents/`, `.github/` | Node 20+ (zero external deps) | `node scripts/verify.mjs --harness` | `AGENTS.md` |

### Architecture Blueprint, ADRs, Design System & Glossary
- **Multi-Platform Architecture Spec (Windows Rust, Web PWA, Android Kotlin, macOS, iOS, Cloud):** `docs/superpowers/specs/2026-12-06-multi-platform-architecture-design.md`
- **Architecture Decision Records (ADRs):** `docs/adr/ADR-001-replace-line-ceilings-with-seam-gates.md`, `docs/adr/ADR-002-hybrid-cb-host-seam-and-meet-captions.md`, `docs/adr/ADR-003-hosted-note-synthesis-and-server-rebalance.md`
- **Design System & Token Reference:** `docs/design/DESIGN.md`, `docs/design/style-guide.json` (runtime SSOT: `web-canvas/src/styles/tokens.css`)
- **Domain & `/codebase-design` Glossary:** `GLOSSARY.md`

---

## 3. Hot-File & Shared-Contract Registry (Collision Prevention)

With **4 vibe coders working in parallel**, these files are the highest merge-conflict and breakage zones. **Never edit them casually as drive-by cleanup:**

| File / Directory | Why It Is Sensitive | Rule for Agents & Devs |
| :--- | :--- | :--- |
| `contracts/` | Shared contract SSOT (`contracts/manifest.json`, `contracts/lexicon/ux-rules.json`, `contracts/seam/`, `contracts/golden-vectors/`). | Treat as wire-contract-frozen by default; validate with `node scripts/verify.mjs --contracts` and pair any schema change with affected surfaces. |
| `web-canvas/src/bridge-client/types.ts` | Shared JSON wire contract with Android WebView bridge (`web-canvas/src/bridge-client/tauriHostLink.ts`, `web-canvas/src/bridge-client/webkitHostLink.ts` stay isolated on `HostLink` v2). | Do **not** change schemas without explicit task approval AND updating `android-app/core-model/` + bridge parity tests. |
| `android-app/core-model/` | Kotlin counterpart of the wire contract & domain invariants. | Pair any protocol edit with `web-canvas/src/bridge-client/types.ts` in the same PR. |
| `web-canvas/src/workspace-views/WorkspaceShell.tsx` | Central layout orchestrator touched by many UI features. | Extract new features into dedicated components/hooks first; keep edits in `WorkspaceShell.tsx` minimal and localized. |
| `web-canvas/src/styles/tokens.css` & `web-canvas/src/styles/editor.css` | Global theme tokens (runtime SSOT) and TipTap rendering rules. | Add additive tokens/classes; keep `docs/design/DESIGN.md` & `docs/design/style-guide.json` synced when adding palette/layout tokens. |
| `contracts/lexicon/ux-rules.json` & `tests/e2e/fixtures/lexicon/ux-rules.ts` | Canonical zero-emoji / banned-jargon lexicon consumed by Web, Chrome Extension, Android, Desktop, Apple, Cloud, and E2E audits. | Never weaken banned-jargon or zero-emoji rules to make a failing test pass. |
| `contracts/manifest.json`, `web-canvas/package.json`, `tests/e2e/package.json`, `chrome-extension/manifest.json`, `android-app/app/build.gradle.kts`, `desktop-app/Cargo.toml`, `apple-app/Config/Version.xcconfig`, `cloud-backbone/package.json` | **8-file SemVer lockstep** (`version` / `versionName` / `MARKETING_VERSION`). | Never hand-edit version numbers individually — always use `node scripts/bump-version.mjs <X.Y.Z>`. |

---

## 4. ADR-001 Architectural Seam Gates & Mechanical Quality Gates

Keyleaf enforces deterministic quality gates via Vitest, Playwright, Cargo, SwiftPM/Xcode, Bun, and Node tests (do not weaken or bypass them):
- **UX Audit (`web-canvas/src/workspace-views/uxAudit.test.ts` + `contracts/lexicon/ux-rules.json`):** Zero emojis in UI source (`src/workspace-views/`, `src/living-editor/`, `src/ui-primitives/`, `src/shared/`, `src/App.tsx`, `web-canvas/index.html`), zero native `<select>`/`<input type="checkbox|range">`, zero `window.alert/confirm/prompt`, zero banned internal jargon in user-facing copy, and `@media (prefers-reduced-motion: reduce)` compliance.
- **ADR-001 Seam Gates (`web-canvas/src/bridge-client/live-browser/liveStreamCoverage.test.ts`):** Artificial file line ceilings were retired under `docs/adr/ADR-001-replace-line-ceilings-with-seam-gates.md`. Instead, Vitest enforces **import-direction boundaries across all 5 web layers** (`bridge-client/` never imports `living-editor/` or `workspace-views/`; `workspace-views/` never reaches into `bridge-client/live-browser/` internals; `living-editor/` never imports `live-browser/` or `workspace-views/`; `ui-primitives/` and `shared/` stay neutral) plus behavioral interface tests on `web-canvas/src/bridge-client/live-browser/pcAiPipeline.ts`, `web-canvas/src/bridge-client/live-browser/browserLiveAdapter.ts`, and `web-canvas/src/bridge-client/live-browser/pcTutorChat.ts`.
- **Contracts & Harness Audit (`node scripts/verify.mjs --harness --contracts`):** Strict JSON/schema validation for `contracts/`, TS/Kotlin wire-contract sync, 8-file SemVer lockstep, hidden-Unicode/Bidi detection, living-doc path linting across all surface `AGENTS.md` files, and secret scanning.
- **Desktop Rust & macOS Tap Gates (`node scripts/verify.mjs --desktop`, CI `desktop-rust-ubuntu` & `desktop-macos`):** Workspace `cargo test` + `cargo clippy --all-targets -- -D warnings` on `desktop-app/Cargo.toml`, Store MSIX `--no-default-features` check, golden-vector parity against `contracts/golden-vectors/host-link-v2.json`, and `swift test` on `desktop-app/macos-audio-tap/Package.swift` (on `macos-15` CI).
- **Apple iOS Swift 6 Gates (`node scripts/verify.mjs --apple`, CI `apple-ios`):** `swift test` on `apple-app/KeyleafCore/Package.swift` (golden-vector parity, loopback token security, Ogg Range bisection, Vietnamese FTS5, Keychain vault) plus `xcodegen generate --spec apple-app/project.yml` and iOS Simulator `xcodebuild` on `macos-15` CI.
- **Cloud Backbone Gates (`node scripts/verify.mjs --cloud`, CI `cloud-backbone`):** 3-state fail-closed guard on `cloud-backbone/package.json`, `cloud-backbone/tsconfig.json`, and `cloud-backbone/supabase/migrations/`, running `bun test` (RLS/CAS/rebalance SQL checks, JWT/SSRF/R2/NoteSynthesis tests, UX lexicon hygiene) and strict `tsc -p cloud-backbone/tsconfig.json --noEmit` via `web-canvas`'s pinned TypeScript compiler.
- **Extension Suite (`chrome-extension/extension.test.mjs`):** 9 checks validating MV3 manifest, JS syntax, zero emojis, zero banned jargon, touch targets `>= 44px`, reduced motion, Meet caption relay logic, and deterministic pinned extension ID.
- **Android Build Invariant (`node scripts/verify.mjs --android`, CI `android`):** Zero Jetpack Compose dependencies — thin Kotlin View shell + direct 120Hz `android.webkit.WebView` + autonomous Kotlin `ForegroundService`, plus CI `llvm-readelf` 16 KB ELF page-alignment verification on every `lib/arm64-v8a/*.so`.

---

## 5. Cross-Platform Workstation Notes

- Every teammate (Windows, macOS, or Linux) bootstraps with `node scripts/setup-dev.mjs`.
- `scripts/env-setup.ps1` is an **optional, portable Windows-only helper**: it relocates caches only when `D:\Caches` (or `KEYLEAF_CACHE_ROOT`) exists, selects a non-GraalVM HotSpot JDK `>= 21` (Temurin 21 or 23; never GraalVM/LibericaNIK), and auto-detects `ANDROID_HOME` and `OPUS_SOURCE_DIR` (when `xiph/opus v1.5.2` `CMakeLists.txt` is present). Teammates on macOS, Linux, or standard Windows machines do **not** need `D:\Caches\` — standard `ANDROID_HOME`, HotSpot `JAVA_HOME` (JDK 21+), `OPUS_SOURCE_DIR` (for Android native audio), `bun`, `cargo`, and `node` work out of the box.
