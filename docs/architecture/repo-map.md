# VoiceNote Repository Architecture & Collaboration Map

## 1. System Topology (4 Surfaces + Shared Wire Contract)

```mermaid
flowchart LR
    subgraph Web["web-canvas (Bun + React 19 + TipTap + Vite 8)"]
        WC_UI["workspace-views / living-editor / ui-primitives"]
        WC_BR["bridge-client/types.ts + live-browser"]
    end

    subgraph Android["android-app (Gradle 8.14 + Kotlin 2.2 + Java 21)"]
        A_CM[":core-model (JVM wire models)"]
        A_NS[":notebook-store (Room + SQLite FTS5)"]
        A_AC[":audio-capture (NDK 27 + CMake + xiph/opus v1.5.2)"]
        A_AI[":ai-pipeline (OkHttp + Patch Pipeline)"]
        A_AP[":audio-playback (Media3)"]
        A_APP[":app (Thin View Shell + WebView + ForegroundService)"]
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
    E2E -.->|"UX lexicon + Bridge parity + Tier 1-5"| Web & Android & Ext
```

---

## 2. Surface Reference Matrix

| Surface | Path | Runtime / Build | Fast Verification Command | Scoped Agent Guide |
| :--- | :--- | :--- | :--- | :--- |
| **Web Canvas** | `web-canvas/` | Bun 1.3+, Vite 8, Vitest 5, Playwright | `bun run typecheck && bun run test && bun run build` | `web-canvas/AGENTS.md` |
| **Android App** | `android-app/` | JDK 21 (Temurin), Gradle 8.14, NDK 27, CMake 3.22.1, `xiph/opus v1.5.2` | `./gradlew :core-model:test testDebugUnitTest --no-daemon` | `android-app/AGENTS.md` |
| **Chrome Extension** | `chrome-extension/` | Node 20+, Manifest V3 (zero npm deps) | `node chrome-extension/extension.test.mjs` | `chrome-extension/AGENTS.md` |
| **E2E Suite** | `tests/e2e/` | Bun 1.3+, Playwright 1.61 | `bun run typecheck` / `bun run test:e2e:contract` | `tests/e2e/AGENTS.md` |
| **Repo Harness** | `scripts/`, `.agents/`, `.github/` | Node 20+ (zero external deps) | `node scripts/verify.mjs --harness` | `AGENTS.md` |

### Architecture Blueprint, ADRs & Glossary
- **Multi-Platform Architecture Spec (Windows Rust, Web PWA, Android Kotlin, macOS, iOS):** `docs/superpowers/specs/2026-12-06-multi-platform-architecture-design.md`
- **Architecture Decision Records (ADRs):** `docs/adr/ADR-001-replace-line-ceilings-with-seam-gates.md`, `docs/adr/ADR-002-hybrid-cb-host-seam-and-meet-captions.md`, `docs/adr/ADR-003-hosted-note-synthesis-and-server-rebalance.md`
- **Domain & `/codebase-design` Glossary:** `GLOSSARY.md`

---

## 3. Hot-File & Shared-Contract Registry (Collision Prevention)

With **4 vibe coders working in parallel**, these files are the highest merge-conflict and breakage zones. **Never edit them casually as drive-by cleanup:**

| File / Directory | Why It Is Sensitive | Rule for Agents & Devs |
| :--- | :--- | :--- |
| `web-canvas/src/bridge-client/types.ts` | Shared JSON wire contract with Android WebView bridge. | Do **not** change schemas without explicit task approval AND updating `android-app/core-model/` + bridge parity tests. |
| `android-app/core-model/` | Kotlin counterpart of the wire contract & domain invariants. | Pair any protocol edit with `web-canvas/src/bridge-client/types.ts` in the same PR. |
| `web-canvas/src/workspace-views/WorkspaceShell.tsx` | Central layout orchestrator touched by many UI features. | Extract new features into dedicated components/hooks first; keep edits in `WorkspaceShell.tsx` minimal and localized. |
| `web-canvas/src/styles/tokens.css` & `editor.css` | Global theme tokens and TipTap rendering rules. | Add additive tokens/classes; avoid renaming existing CSS variables without team coordination. |
| `tests/e2e/fixtures/lexicon/ux-rules.ts` | Single lexicon consumed by both `web-canvas` UX audit and `chrome-extension/extension.test.mjs`. | Never weaken banned-jargon or zero-emoji rules to make a failing test pass. |
| `web-canvas/package.json`, `tests/e2e/package.json`, `chrome-extension/manifest.json`, `android-app/app/build.gradle.kts` | 4-file SemVer lockstep (`version` / `versionName`). | Never hand-edit version numbers individually — always use `node scripts/bump-version.mjs <X.Y.Z>`. |

---

## 4. Module Line Ceilings & Mechanical Quality Gates

VoiceNote already enforces strict quality gates via Vitest & Node tests (do not weaken or bypass them):
- **UX Audit (`web-canvas/src/workspace-views/uxAudit.test.ts`):** Zero emojis in UI source, zero native `<select>`/`<input type="checkbox|range">`, zero `window.alert/confirm/prompt`, zero banned internal jargon in user-facing copy, and `@media (prefers-reduced-motion: reduce)` compliance.
- **Module Line Ceilings (`web-canvas/src/bridge-client/live-browser/liveStreamCoverage.test.ts`):** Keeps core pipeline files concise (`vite.config.ts < 160`, `pcAiClient.ts < 480`, `pcAiPipeline.ts < 640`, `pcCoverageLedger.ts < 260`, `pcLectureRefiner.ts < 380`, `browserLiveAdapter.ts < 645`, `liveStreamCoverage.test.ts < 500`).
- **Extension Suite (`chrome-extension/extension.test.mjs`):** 8 checks validating MV3 manifest, JS syntax, zero emojis, zero banned jargon, touch targets `>= 44px`, and Meet caption relay logic.
- **Android Build Invariant:** Zero Jetpack Compose dependencies — Android uses a thin Kotlin View shell + direct 120Hz `android.webkit.WebView` + autonomous Kotlin `ForegroundService`.

---

## 5. Cross-Platform Workstation Notes

- Every teammate (Windows, macOS, or Linux) bootstraps with `node scripts/setup-dev.mjs`.
- `scripts/env-setup.ps1` is an **optional Windows-specific cache-relocation helper** for machines with constrained `C:` drives (`D:\Caches\`). Teammates on macOS, Linux, or standard Windows machines do **not** need `D:\Caches\` — standard `ANDROID_HOME`, `JAVA_HOME` (JDK 21 Temurin), `OPUS_SOURCE_DIR` (if building Android native audio), `bun`, and `node` work out of the box.
