---
description: Scoped Agent Rules for Keyleaf android-app (Kotlin 2.2, Gradle 9.7.1, AGP 9.5.3, JDK 21+ HotSpot, NDK 27 + Opus)
---

# Keyleaf `android-app/` — Agent Guide

Read root `AGENTS.md` first. These rules apply to every change inside `android-app/`.

> **Package & Native Identity:** Android Kotlin packages (`com.keyleaf.*`), `applicationId = "com.keyleaf.app"`, Room schemas (`com.keyleaf.store.db.NotebookDatabase`), and JNI Opus symbols (`libkeyleaf_opus.so` / `Java_com_keyleaf_audiocapture_opus_OpusNativeBridge_*`) all use the `com.keyleaf` namespace.

## Toolchain & Native Build Requirements
- **JDK:** **JDK 21+ HotSpot (Temurin 21 or 23; avoid GraalVM/LibericaNIK)** (`sourceCompatibility` / `targetCompatibility` = Java 21; GraalVM/LibericaNIK breaks AGP `JdkImageTransform`).
- **Gradle:** Wrapper `9.7.1`, **AGP 9.5.3** (built-in Kotlin), Kotlin `2.2.21`, KSP `2.3.15`, `compileSdk = 36`, `buildToolsVersion = "36.0.0"`, `minSdk = 29`, `targetSdk = 36`, ABI `arm64-v8a`.
- **Native Audio (`:audio-capture`):** Requires Android NDK `27.0.12077973`, CMake `3.22.1`, `ffmpeg`/`ffprobe` on `PATH` (used by `OggOpusMuxerAndCoalescerTest`), and `xiph/opus` tag `v1.5.2` pointed to by `OPUS_SOURCE_DIR` (or placed at `android-app/audio-capture/src/main/cpp/third_party/opus`). On Windows, optional helper `scripts/env-setup.ps1` auto-detects Temurin 21/23, `ANDROID_HOME`, and `OPUS_SOURCE_DIR`.
- **WebView Bundle Coupling:** `web-canvas/` builds static assets into `android-app/app/src/main/assets/web/` (gitignored). Run `bun run build` inside `web-canvas/` before building a full APK.

## Module Boundaries
- `:core-model` — Pure JVM Kotlin models, invariants, and JSON wire-contract DTOs (must stay in parity with `web-canvas/src/bridge-client/types.ts`).
- `:notebook-store` — Room + bundled SQLite FTS5 persistence, CAS mutation engine, fractional indexing, Markdown export.
- `:audio-capture` — Foreground audio engine, Silero VAD (ONNX Runtime), Butterworth DSP, JNI Opus encoder (`opus_jni.cpp`), Ogg muxer.
- `:ai-pipeline` — OkHttp AI adapter, JSON repair parser, context builder, anti-flicker gatekeeper, patch pipeline.
- `:audio-playback` — Media3 lecture player with pre-roll, clamping, and looper callback gating.
- `:app` — Thin native View shell, direct 120Hz `android.webkit.WebView` host, `WebBridge`, `DataStore-Tink` credential vault, `ForegroundService`, `OutboxDrainWorker`.

## Canonical Verification Commands
From `android-app/`:
- Fast pure-JVM contract tests: `./gradlew :core-model:test --no-daemon --console=plain`
- All unit tests (offline-safe; `LiveAiEndpointIntegrationTest` skips when no local server is running):
  `./gradlew :core-model:test testDebugUnitTest --no-daemon --console=plain`
- Full Debug APK (requires `OPUS_SOURCE_DIR` + `web-canvas` build):
  `./gradlew :app:assembleDebug --no-daemon --console=plain`

## Hard Invariants
1. **No Jetpack Compose:** Keep `:app` as a thin native `View` shell + direct `WebView` to protect 120Hz scrolling and workstation RAM limits.
2. **Memory Caps:** Preserve `org.gradle.jvmargs` and `kotlin.daemon.jvm.options` in `android-app/gradle.properties`.
3. **UX Copy Cleanliness:** Android XML strings and notification copy must remain free of emojis and internal technical jargon (scanned by `tests/e2e/helpers/android-runner.ts` against `contracts/lexicon/ux-rules.json`).
4. **8-File Version Sync:** Do not hand-edit `versionName` or `versionCode` in `android-app/app/build.gradle.kts` independently; use `node scripts/bump-version.mjs <X.Y.Z>`.
5. **Zero Secrets:** Never commit `local.properties`, signing keystores (`*.jks`, `*.keystore`, `*.p12`, `*.pfx`), or API tokens.
6. **Single Inset Seam:** `android-app/app/src/main/kotlin/com/keyleaf/app/MainActivity.kt` calls `enableEdgeToEdge()`, pads `rootContainer` with `SystemBarsSync.INSET_TYPES` (`systemBars() or displayCutout() or ime()`), and returns `WindowInsetsCompat.CONSUMED` so Chromium WebView receives `0px` CSS `env(safe-area-inset-*)` without double-padding `web-canvas/src/workspace-views/WorkspaceShell.tsx`. Keep `android-app/app/src/main/kotlin/com/keyleaf/app/ui/SystemBarsSync.kt` free of deprecated `window.statusBarColor` / `window.navigationBarColor` assignments.
