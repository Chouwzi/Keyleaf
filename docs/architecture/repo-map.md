# Keyleaf Repository Architecture & Collaboration Map

> **Naming Boundary:** Product, brand, docs, packages, skills, and CI are **Keyleaf** (`Chouwzi/Keyleaf`). Android `com.voicenote.*` package/JNI paths remain staged for Slice 2 after open teammate PRs merge.

## 1. System Topology (4 Repository Surfaces + Shared Contracts)

```mermaid
flowchart LR
    subgraph Contracts["contracts (Canonical Lexicon, Seam Schemas & Golden Vectors)"]
        C_LEX["lexicon/ux-rules.json + manifest.json"]
        C_SEAM["seam/*.schema.json + golden-vectors/*.json"]
    end

    subgraph Web["web-canvas (Bun + React 19 + TipTap + Vite 8)"]
        WC_UI["workspace-views / living-editor / ui-primitives / shared"]
        WC_BR["bridge-client/types.ts + live-browser"]
    end

    subgraph Android["android-app (Gradle 8.14 + AGP 8.13.2 + Kotlin 2.2 + JDK 21+)"]
        A_CM[":core-model (JVM wire models)"]
        A_NS[":notebook-store (Room + SQLite FTS5)"]
        A_AC[":audio-capture (NDK 27 + CMake + xiph/opus v1.5.2)"]
        A_AI[":ai-pipeline (OkHttp + Patch Pipeline)"]
        A_AP[":audio-playback (Media3)"]
        A_APP[":app (Thin View Shell + WebView + Tink Vault + ForegroundService)"]
    end

    subgraph Ext["chrome-extension (Manifest V3, Zero Deps)"]
        EXT_BG["background.js + meet-content.js + sidepanel.*"]
    end

    subgraph E2E["tests/e2e (Bun + Playwright 5 Tiers)"]
        E2E_T["contract.spec.ts + tier1..tier5 + fixtures/lexicon/ux-rules.ts"]
    end

    WC_UI --> WC_BR
    WC_BR <-->|"JSON Bridge Wire Contract"| A_CM
    Web -->|"vite build -> assets/web/"| A_APP
    A_APP --> A_CM & A_NS & A_AC & A_AI & A_AP
    Ext -->|"Meet captions & localhost:5173 live mode"| Web
    Contracts -.->|"Canonical UX lexicon & wire parity"| Web & Android & Ext & E2E
    E2E -.->|"Bridge parity + Tier 1-5"| Web & Android & Ext
```

---

## 2. Surface Reference Matrix

| Surface | Path | Runtime / Build | Fast Verification Command | Scoped Agent Guide |
| :--- | :--- | :--- | :--- | :--- |
| **Web Canvas** | `web-canvas/` | Bun 1.3+, Vite 8, Vitest 5, Playwright | `bun run typecheck && bun run test && bun run build` | `web-canvas/AGENTS.md` |
| **Android App** | `android-app/` | JDK 21+ HotSpot (Temurin 21/23), Gradle 8.14, AGP 8.13.2, NDK 27, CMake 3.22.1, `xiph/opus v1.5.2` | `./gradlew :core-model:test testDebugUnitTest --no-daemon --console=plain` | `android-app/AGENTS.md` |
| **Chrome Extension** | `chrome-extension/` | Node 20+, Manifest V3 (zero npm deps) | `node chrome-extension/extension.test.mjs` | `chrome-extension/AGENTS.md` |
| **E2E Suite** | `tests/e2e/` | Bun 1.3+, Playwright 1.61 | `bun run typecheck` / `bun run test:e2e:contract` | `tests/e2e/AGENTS.md` |
| **Shared Contracts** | `contracts/` | Canonical JSON schemas, lexicon, golden vectors | `node scripts/verify.mjs --contracts` | `AGENTS.md` |
| **Repo Harness** | `scripts/`, `.agents/`, `.github/` | Node 20+ (zero external deps) | `node scripts/verify.mjs --harness` | `AGENTS.md` |

### Architecture Blueprint, ADRs, Design System & Glossary
- **Multi-Platform Architecture Spec (Windows Rust, Web PWA, Android Kotlin, macOS, iOS):** `docs/superpowers/specs/2026-12-06-multi-platform-architecture-design.md`
- **Architecture Decision Records (ADRs):** `docs/adr/ADR-001-replace-line-ceilings-with-seam-gates.md`, `docs/adr/ADR-002-hybrid-cb-host-seam-and-meet-captions.md`, `docs/adr/ADR-003-hosted-note-synthesis-and-server-rebalance.md`
- **Design System & Token Reference:** `docs/design/DESIGN.md`, `docs/design/style-guide.json` (runtime SSOT: `web-canvas/src/styles/tokens.css`)
- **Domain & `/codebase-design` Glossary:** `GLOSSARY.md`

---

## 3. Hot-File & Shared-Contract Registry (Collision Prevention)

With **4 vibe coders working in parallel**, these files are the highest merge-conflict and breakage zones. **Never edit them casually as drive-by cleanup:**

| File / Directory | Why It Is Sensitive | Rule for Agents & Devs |
| :--- | :--- | :--- |
| `contracts/` | Shared contract SSOT (`contracts/manifest.json`, `contracts/lexicon/ux-rules.json`, `contracts/seam/`, `contracts/golden-vectors/`). | Treat as wire-contract-frozen by default; validate with `node scripts/verify.mjs --contracts` and pair any schema change with affected surfaces. |
| `web-canvas/src/bridge-client/types.ts` | Shared JSON wire contract with Android WebView bridge. | Do **not** change schemas without explicit task approval AND updating `android-app/core-model/` + bridge parity tests. |
| `android-app/core-model/` | Kotlin counterpart of the wire contract & domain invariants. | Pair any protocol edit with `web-canvas/src/bridge-client/types.ts` in the same PR. |
| `web-canvas/src/workspace-views/WorkspaceShell.tsx` | Central layout orchestrator touched by many UI features. | Extract new features into dedicated components/hooks first; keep edits in `WorkspaceShell.tsx` minimal and localized. |
| `web-canvas/src/styles/tokens.css` & `web-canvas/src/styles/editor.css` | Global theme tokens (runtime SSOT) and TipTap rendering rules. | Add additive tokens/classes; keep `docs/design/DESIGN.md` & `docs/design/style-guide.json` synced when adding palette/layout tokens. |
| `contracts/lexicon/ux-rules.json` & `tests/e2e/fixtures/lexicon/ux-rules.ts` | Canonical zero-emoji / banned-jargon lexicon consumed by Web, Chrome Extension, Android, and E2E audits. | Never weaken banned-jargon or zero-emoji rules to make a failing test pass. |
| `contracts/manifest.json`, `web-canvas/package.json`, `tests/e2e/package.json`, `chrome-extension/manifest.json`, `android-app/app/build.gradle.kts` | **5-file SemVer lockstep** (`version` / `versionName`). | Never hand-edit version numbers individually — always use `node scripts/bump-version.mjs <X.Y.Z>`. |

---

## 4. ADR-001 Architectural Seam Gates & Mechanical Quality Gates

Keyleaf enforces deterministic quality gates via Vitest, Playwright, and Node tests (do not weaken or bypass them):
- **UX Audit (`web-canvas/src/workspace-views/uxAudit.test.ts` + `contracts/lexicon/ux-rules.json`):** Zero emojis in UI source (`src/workspace-views/`, `src/living-editor/`, `src/ui-primitives/`, `src/shared/`, `src/App.tsx`, `web-canvas/index.html`), zero native `<select>`/`<input type="checkbox|range">`, zero `window.alert/confirm/prompt`, zero banned internal jargon in user-facing copy, and `@media (prefers-reduced-motion: reduce)` compliance.
- **ADR-001 Seam Gates (`web-canvas/src/bridge-client/live-browser/liveStreamCoverage.test.ts`):** Artificial file line ceilings were retired under `docs/adr/ADR-001-replace-line-ceilings-with-seam-gates.md`. Instead, Vitest enforces **import-direction boundaries across all 5 web layers** (`bridge-client/` never imports `living-editor/` or `workspace-views/`; `workspace-views/` never reaches into `bridge-client/live-browser/` internals; `living-editor/` never imports `live-browser/` or `workspace-views/`; `ui-primitives/` and `shared/` stay neutral) plus behavioral interface tests on `web-canvas/src/bridge-client/live-browser/pcAiPipeline.ts`, `web-canvas/src/bridge-client/live-browser/browserLiveAdapter.ts`, and `web-canvas/src/bridge-client/live-browser/pcTutorChat.ts`.
- **Contracts & Harness Audit (`node scripts/verify.mjs --harness --contracts`):** Strict JSON/schema validation for `contracts/`, TS/Kotlin wire-contract sync, 5-file SemVer lockstep, hidden-Unicode/Bidi detection, living-doc path linting, and secret scanning.
- **Extension Suite (`chrome-extension/extension.test.mjs`):** 8 checks validating MV3 manifest, JS syntax, zero emojis, zero banned jargon, touch targets `>= 44px`, reduced motion, and Meet caption relay logic.
- **Android Build Invariant:** Zero Jetpack Compose dependencies — Android uses a thin Kotlin View shell + direct 120Hz `android.webkit.WebView` + autonomous Kotlin `ForegroundService`.

---

## 5. Cross-Platform Workstation Notes

- Every teammate (Windows, macOS, or Linux) bootstraps with `node scripts/setup-dev.mjs`.
- `scripts/env-setup.ps1` is an **optional, portable Windows-only helper**: it relocates caches only when `D:\Caches` (or `KEYLEAF_CACHE_ROOT`) exists, selects a non-GraalVM HotSpot JDK `>= 21` (Temurin 21 or 23; never GraalVM/LibericaNIK), and auto-detects `ANDROID_HOME` and `OPUS_SOURCE_DIR` (when `xiph/opus v1.5.2` `CMakeLists.txt` is present). Teammates on macOS, Linux, or standard Windows machines do **not** need `D:\Caches\` — standard `ANDROID_HOME`, HotSpot `JAVA_HOME` (JDK 21+), `OPUS_SOURCE_DIR` (for Android native audio), `bun`, and `node` work out of the box.
